import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import { requireUser } from './shared'
import { input } from './input'
import { serverQuery } from './query'

/**
 * Tasks. Any member sees and completes any task — a
 * two-person fund has no private to-do lists; personal filtering is the
 * client's "mine" scope, not a permission.
 */

const isoDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/, { message: 'Expected YYYY-MM-DD' }),
)

const uuid = Schema.String.check(Schema.isUUID())

export const createTask = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        content: Schema.Trim.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(500),
        ),
        dueDate: Schema.optional(Schema.NullOr(isoDate)),
        assigneeId: Schema.optional(Schema.String),
        entityIds: Schema.optional(
          Schema.Array(uuid).check(Schema.isMaxLength(10)),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { createTaskProgram } = await import('#/lib/tasks/create')
    const { effectFn } = await import('./effect')
    return effectFn(createTaskProgram)({
      content: data.content,
      dueDate: data.dueDate ?? null,
      assigneeId: data.assigneeId ?? u.id,
      createdBy: u.id,
      entityIds: data.entityIds ?? [],
    })
  })

/**
 * One tab of the Tasks list for one params object: `tab` (Open unless
 * named), `whose` (everyone's unless `mine`, which the reader's session
 * turns into the assignee), `about` a record, Done's `cursor`, and `focus`,
 * the task a `/tasks?task=<id>` link lands on, carried even when it closed
 * too long ago to sit on the first page. The read lives outside the
 * server-fn modules so a test can call it without a request; this is the
 * request half only.
 */
export const listTasks = createServerFn()
  .validator(
    input(
      Schema.UndefinedOr(
        Schema.Struct({
          tab: Schema.optional(Schema.Literals(['open', 'done'])),
          whose: Schema.optional(Schema.Literals(['mine', 'everyone'])),
          about: Schema.optional(uuid),
          cursor: Schema.optional(
            Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,400}$/)),
          ),
          focus: Schema.optional(uuid),
        }),
      ),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { listTasksProgram } = await import('#/lib/tasks/list')
    const { effectFn } = await import('./effect')
    return effectFn(listTasksProgram)({
      tab: data?.tab ?? 'open',
      assignee: data?.whose === 'mine' ? u.id : undefined,
      about: data?.about,
      cursor: data?.cursor,
      focus: data?.focus,
    })
  })

/** Open tasks per due day, overdue through tomorrow: the sidebar's `n due`. */
export const listDueTaskDays = createServerFn().handler(async () => {
  await requireUser()
  const { dueDaysProgram } = await import('#/lib/tasks/list')
  const { effectFn } = await import('./effect')
  return effectFn(dueDaysProgram)()
})

const listEntityTasksProgram = Effect.fn('listEntityTasksProgram')(function* (
  entityId: string,
) {
  return yield* serverQuery(() =>
    db
      .select({
        id: task.id,
        content: task.content,
        dueDate: task.dueDate,
        assigneeName: user.name,
      })
      .from(taskEntity)
      .innerJoin(task, eq(task.id, taskEntity.taskId))
      .innerJoin(user, eq(user.id, task.assigneeId))
      .where(and(eq(taskEntity.entityId, entityId), isNull(task.doneAt)))
      .orderBy(asc(task.dueDate)),
  )
})

export const listEntityTasks = createServerFn()
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { effectFn } = await import('./effect')
    return effectFn(listEntityTasksProgram)(data.entityId)
  })

const setTaskDoneProgram = Effect.fn('setTaskDoneProgram')(function* (
  id: string,
  done: boolean,
) {
  yield* serverQuery(() =>
    db
      .update(task)
      .set({ doneAt: done ? new Date() : null })
      .where(eq(task.id, id)),
  )
  return { ok: true }
})

export const setTaskDone = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid, done: Schema.Boolean })))
  .handler(async ({ data }) => {
    await requireUser()
    const { effectFn } = await import('./effect')
    return effectFn(setTaskDoneProgram)(data.id, data.done)
  })

/** A task's due day, moved from its row's `···` or its day. */
export const setTaskDue = createServerFn({ method: 'POST' })
  .validator(
    input(Schema.Struct({ id: uuid, dueDate: Schema.NullOr(isoDate) })),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { setTaskDueProgram } = await import('#/lib/tasks/edit')
    const { effectFn } = await import('./effect')
    return effectFn(setTaskDueProgram)(data.id, data.dueDate)
  })

/**
 * The task window's Save: words, day, assignee and the records it is about,
 * in one write. `entityIds` is the whole set; a link it leaves out goes.
 */
export const editTask = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        id: uuid,
        content: Schema.Trim.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(500),
        ),
        dueDate: Schema.NullOr(isoDate),
        assigneeId: Schema.String.check(Schema.isMinLength(1)),
        entityIds: Schema.Array(uuid).check(Schema.isMaxLength(10)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { editTaskProgram } = await import('#/lib/tasks/edit')
    const { effectFn } = await import('./effect')
    return effectFn(editTaskProgram)(data)
  })

/** What the task window's `About` sheet offers before a word is typed. */
export const listLikelyTaskRecords = createServerFn().handler(async () => {
  await requireUser()
  const { likelyTaskRecordsProgram } = await import('#/lib/tasks/likely')
  const { effectFn } = await import('./effect')
  return effectFn(likelyTaskRecordsProgram)()
})

const deleteTaskProgram = Effect.fn('deleteTaskProgram')(function* (
  id: string,
) {
  yield* serverQuery(() => db.delete(task).where(eq(task.id, id)))
  return { ok: true }
})

export const deleteTask = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { effectFn } = await import('./effect')
    return effectFn(deleteTaskProgram)(data.id)
  })
