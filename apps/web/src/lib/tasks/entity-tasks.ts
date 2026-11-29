import { Effect } from 'effect'
import { and, asc, count, eq, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import {
  TaskQueryFailed,
  linkedEntitiesProgram,
  taskWriteUpsProgram,
} from './list'

/**
 * The Tasks section on a record's or a space's Overview: everyone's open
 * tasks about it, soonest first and dateless last, as many as the section
 * shows, with the count of all of them for its `n more ›`. A row is the
 * list read's row, so the menu, the window and the finish take it as is.
 * `listEntityTasks` is the request half only.
 */

/** How many rows the section shows before `n more ›`. */
export const ENTITY_TASKS_SHOWN = 5

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TaskQueryFailed({ cause }),
  })

export const entityTasksProgram = Effect.fn('entityTasksProgram')(function* (
  entityId: string,
  /** The reader: a task names its write-up only to someone who may read it. */
  readerId?: string,
) {
  const open = and(eq(taskEntity.entityId, entityId), isNull(task.doneAt))
  const [rows, counted] = yield* Effect.all([
    query(() =>
      db
        .select({
          id: task.id,
          content: task.content,
          dueDate: task.dueDate,
          assigneeId: task.assigneeId,
          assigneeName: user.name,
          createdAt: task.createdAt,
          sourceNoteId: task.sourceNoteId,
        })
        .from(taskEntity)
        .innerJoin(task, eq(task.id, taskEntity.taskId))
        .innerJoin(user, eq(user.id, task.assigneeId))
        .where(open)
        // Postgres sorts nulls last on `asc`: a dateless task ends the list.
        .orderBy(asc(task.dueDate), asc(task.createdAt), asc(task.id))
        .limit(ENTITY_TASKS_SHOWN),
    ),
    query(() =>
      db
        .select({ n: count() })
        .from(taskEntity)
        .innerJoin(task, eq(task.id, taskEntity.taskId))
        .where(open),
    ),
  ])
  const [links, writeUps] = yield* Effect.all([
    linkedEntitiesProgram(rows.map((t) => t.id)),
    taskWriteUpsProgram(rows, readerId),
  ])
  return {
    rows: rows.map((t) => ({
      id: t.id,
      content: t.content,
      dueDate: t.dueDate,
      assigneeId: t.assigneeId,
      assigneeName: t.assigneeName,
      doneAt: null,
      createdAt: t.createdAt.toISOString(),
      entities: links.get(t.id) ?? [],
      writeUp: writeUps.get(t.id) ?? null,
    })),
    /** Every open task about the record, the shown ones included. */
    total: counted.at(0)?.n ?? 0,
  }
})
