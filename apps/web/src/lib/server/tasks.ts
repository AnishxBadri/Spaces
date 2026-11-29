import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { task } from '@spaces/db/schema/tasks'
import { requireUser } from './shared'
import { input } from './input'
import { serverQueryIn } from './query'
import { taskListFields, taskReadOf } from '#/lib/tasks/filter'

const serverQuery = serverQueryIn('tasks')

export type { ActionItem } from '#/lib/tasks/action-items'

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
 * turns into the assignee), the Filter panel's facets, the search and
 * Open's sort, the reader's `today`, Done's `cursor`, and `focus`, the task
 * a `/tasks?task=<id>` link lands on, carried even when it closed too long
 * ago to sit on the first page. The read lives outside the server-fn
 * modules so a test can call it without a request; this is the request
 * half only.
 */
export const listTasks = createServerFn()
  .validator(
    input(
      Schema.UndefinedOr(
        Schema.Struct({
          ...taskListFields,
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
      ...taskReadOf(data, u.id),
      reader: u.id,
      cursor: data?.cursor,
      focus: data?.focus,
    })
  })

/**
 * The `Action items` band over Tasks › Open: the pending action items whose
 * task would be the reader's under `mine`, else everyone's. The session
 * names the reader; the client never does.
 */
export const listActionItems = createServerFn()
  .validator(
    input(Schema.Struct({ whose: Schema.Literals(['mine', 'everyone']) })),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { actionItemsProgram } = await import('#/lib/tasks/action-items')
    const { effectFn } = await import('./effect')
    return effectFn(actionItemsProgram)(
      u.id,
      data.whose === 'mine' ? u.id : undefined,
    )
  })

/**
 * The reader's open tasks per due day, overdue through tomorrow: the
 * sidebar's `n due`. The session names the reader; the client never does.
 */
export const listDueTaskDays = createServerFn().handler(async () => {
  const u = await requireUser()
  const { dueDaysProgram } = await import('#/lib/tasks/list')
  const { effectFn } = await import('./effect')
  return effectFn(dueDaysProgram)(u.id)
})

/**
 * A record's or a space's Tasks section: its first open tasks, how many are
 * open, and the reader, whose own tasks the rows print no name on.
 */
export const listEntityTasks = createServerFn()
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { entityTasksProgram } = await import('#/lib/tasks/entity-tasks')
    const { effectFn } = await import('./effect')
    const read = await effectFn(entityTasksProgram)(data.entityId, u.id)
    return { ...read, readerId: u.id }
  })

const setTaskDoneProgram = Effect.fn('setTaskDoneProgram')(function* (
  id: string,
  done: boolean,
) {
  yield* serverQuery(
    () =>
      db
        .update(task)
        .set({ doneAt: done ? new Date() : null })
        .where(eq(task.id, id)),
    'saveTask',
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
  yield* serverQuery(() => db.delete(task).where(eq(task.id, id)), 'saveTask')
  return { ok: true }
})

export const deleteTask = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { effectFn } = await import('./effect')
    return effectFn(deleteTaskProgram)(data.id)
  })
