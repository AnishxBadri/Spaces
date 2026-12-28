import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'

/**
 * A task's edits: the task window's save, and `Move to`'s day. Outside the
 * server-fn modules so a test can run them without a request. Any member
 * edits any task, as any member completes one.
 */

export class TaskEditFailed extends Schema.TaggedError<TaskEditFailed>()(
  'TaskEditFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.saveTask
}

/** The id names no task, or the assignee no member. */
export class TaskEditRefused extends Schema.TaggedError<TaskEditRefused>()(
  'TaskEditRefused',
  { message: Schema.String },
) {}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TaskEditFailed({ cause }),
  })

const updated = (rows: ReadonlyArray<{ id: string }>) =>
  rows.length === 0
    ? Effect.fail(new TaskEditRefused({ message: 'Task not found' }))
    : Effect.succeed({ ok: true as const })

/** Set or clear a task's due day (`YYYY-MM-DD`); dateless is legal. */
export const setTaskDueProgram = Effect.fn('setTaskDueProgram')(function* (
  id: string,
  dueDate: string | null,
) {
  const rows = yield* query(() =>
    db
      .update(task)
      .set({ dueDate })
      .where(eq(task.id, id))
      .returning({ id: task.id }),
  )
  return yield* updated(rows)
})

/**
 * Close or reopen a task. Closing a closed task keeps its first close time,
 * so a second "done" never moves it to another day's band.
 */
export const setTaskDoneProgram = Effect.fn('setTaskDoneProgram')(function* (
  id: string,
  done: boolean,
) {
  const rows = yield* query(() =>
    db
      .update(task)
      .set({ doneAt: done ? sql`coalesce(${task.doneAt}, now())` : null })
      .where(eq(task.id, id))
      .returning({ id: task.id }),
  )
  return yield* updated(rows)
})

/** Everything the task window holds, as it stood when Save was pressed. */
export type TaskEdit = {
  id: string
  content: string
  /** `YYYY-MM-DD`, or null for a dateless task. */
  dueDate: string | null
  assigneeId: string
  /** The records it is about, whole: links not named here are removed. */
  entityIds: ReadonlyArray<string>
}

/**
 * The window's save: words, day, assignee and records in one transaction,
 * so a refused assignee or a bad link leaves the task as it was. The links
 * are diffed rather than rewritten, so an untouched link keeps its row.
 */
export const editTaskProgram = Effect.fn('editTaskProgram')(function* (
  edit: TaskEdit,
) {
  const want = [...new Set(edit.entityIds)]
  return yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const member = await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, edit.assigneeId))
          .limit(1)
        if (member.length === 0)
          throw new TaskEditRefused({ message: 'No such member' })
        const rows = await tx
          .update(task)
          .set({
            content: edit.content,
            dueDate: edit.dueDate,
            assigneeId: edit.assigneeId,
          })
          .where(eq(task.id, edit.id))
          .returning({ id: task.id })
        if (rows.length === 0)
          throw new TaskEditRefused({ message: 'Task not found' })
        const had = (
          await tx
            .select({ entityId: taskEntity.entityId })
            .from(taskEntity)
            .where(eq(taskEntity.taskId, edit.id))
        ).map((r) => r.entityId)
        const gone = had.filter((e) => !want.includes(e))
        const added = want.filter((e) => !had.includes(e))
        if (gone.length > 0)
          await tx
            .delete(taskEntity)
            .where(
              and(
                eq(taskEntity.taskId, edit.id),
                inArray(taskEntity.entityId, gone),
              ),
            )
        if (added.length > 0)
          await tx
            .insert(taskEntity)
            .values(added.map((entityId) => ({ taskId: edit.id, entityId })))
        return { ok: true as const }
      }),
    // A refusal comes out of the transaction already tagged; anything else
    // drizzle threw (a link to no record, begin, commit) is a failure.
    catch: (cause) =>
      cause instanceof TaskEditRefused ? cause : new TaskEditFailed({ cause }),
  })
})
