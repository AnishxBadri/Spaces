import { Effect, Schema } from 'effect'
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, objectDef } from '@spaces/db/schema'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import { DONE_WINDOW } from './bands'
import type { TasksTab } from './bands'
import type { DueDay } from './due'
import { TASK_RECORD_KINDS } from './kinds'

/**
 * The /tasks read, outside the server-fn barrel so a test can run it without
 * a request — `listTasks` is the request half only. One tab at a time, for
 * one params object: what Filter and the search add later are more fields
 * on it, never another argument.
 *
 * Open is every open task, soonest first. Done is a log read 50 at a time,
 * newest first, by a cursor. A Cmd-K hit routes to `/tasks?task=<id>`, and a
 * task closed long ago falls outside the first page, so `focus` names a task
 * the page must carry regardless.
 */

export class TaskQueryFailed extends Schema.TaggedError<TaskQueryFailed>()(
  'TaskQueryFailed',
  { cause: Schema.Defect() },
) {}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TaskQueryFailed({ cause }),
  })

/**
 * The records a task is linked to. `objectSlug` travels with every row —
 * a custom record's page lives under its object's slug, and `recordPath`
 * needs it to build `/o/:slug/:id` instead of dropping the link.
 */
type LinkedEntity = {
  id: string
  name: string
  kind: string
  objectSlug: string | null
  /** AI never reads it; Today marks the row with a lock. */
  sensitive: boolean
}

const taskColumns = {
  id: task.id,
  content: task.content,
  dueDate: task.dueDate,
  assigneeId: task.assigneeId,
  assigneeName: user.name,
  doneAt: task.doneAt,
  createdAt: task.createdAt,
  // Postgres's own print of the instant: a cursor built from it loses no
  // precision on the way back, which a JS `Date` would.
  doneAtText: sql<string | null>`${task.doneAt}::text`,
}

/** The list read's one params object. */
export type TasksQuery = {
  tab: TasksTab
  /** One member's tasks; undefined is everyone's. */
  assignee?: string | undefined
  /** Only the tasks about this record. */
  about?: string | undefined
  /** Done's next page, from the page before; absent for the first. */
  cursor?: string | undefined
  /**
   * A task the first page must carry. It decides the tab, and widens the
   * read to everyone when `assignee` would hide it.
   */
  focus?: string | undefined
}

const linkedEntitiesProgram = Effect.fn('linkedEntitiesProgram')(function* (
  taskIds: Array<string>,
): Effect.fn.Return<Map<string, Array<LinkedEntity>>, TaskQueryFailed> {
  const map = new Map<string, Array<LinkedEntity>>()
  if (taskIds.length === 0) return map
  const rows = yield* query(() =>
    db
      .select({
        taskId: taskEntity.taskId,
        id: entity.id,
        name: entity.canonicalName,
        kind: entity.kind,
        objectSlug: objectDef.slug,
        sensitive: entity.sensitive,
      })
      .from(taskEntity)
      .innerJoin(entity, eq(entity.id, taskEntity.entityId))
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(inArray(taskEntity.taskId, taskIds)),
  )
  for (const r of rows) {
    const list = map.get(r.taskId) ?? []
    list.push({
      id: r.id,
      name: r.name,
      kind: r.kind,
      objectSlug: r.objectSlug,
      sensitive: r.sensitive,
    })
    map.set(r.taskId, list)
  }
  return map
})

/** A record's Tasks section builds its rows' records the same way. */
export { linkedEntitiesProgram }

/** Every read here selects the same row, with the assignee's name. */
const selectTasks = () =>
  db
    .select(taskColumns)
    .from(task)
    .innerJoin(user, eq(user.id, task.assigneeId))
    .$dynamic()

/** The record an `about` filter names, by its name; null for an unknown id. */
export type TaskScope = { id: string; name: string; kind: string }

/** Done's cursor: the last row's close as Postgres printed it, and its id. */
type DoneCursor = { at: string; id: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PG_INSTANT =
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?[+-]\d\d(:\d\d)?$/

const encodeCursor = (c: DoneCursor): string =>
  Buffer.from(`${c.at}|${c.id}`).toString('base64url')

/** The cursor, or null when it is not one this read wrote. */
const decodeCursor = (raw: string): DoneCursor | null => {
  const [at, id] = Buffer.from(raw, 'base64url').toString().split('|')
  if (!PG_INSTANT.test(at) || !UUID.test(id)) return null
  return { at, id }
}

export const listTasksProgram = Effect.fn('listTasksProgram')(function* (
  params: TasksQuery,
) {
  const { about, cursor, focus } = params
  const linked =
    about === undefined
      ? undefined
      : sql`exists (select 1 from ${taskEntity} where ${taskEntity.taskId} = ${task.id} and ${taskEntity.entityId} = ${about})`

  // A focused task picks the tab it lives in and, when the assignee would
  // hide it, the whole team. A task the record filter leaves out, or an
  // unknown id, focuses nothing.
  const focused =
    focus === undefined || cursor !== undefined
      ? undefined
      : (yield* query(() =>
          db
            .select({
              id: task.id,
              doneAt: task.doneAt,
              assigneeId: task.assigneeId,
            })
            .from(task)
            .where(and(eq(task.id, focus), linked))
            .limit(1),
        )).at(0)
  const tab: TasksTab =
    focused === undefined
      ? params.tab
      : focused.doneAt === null
        ? 'open'
        : 'done'
  const widened =
    focused !== undefined &&
    params.assignee !== undefined &&
    focused.assigneeId !== params.assignee
  const assignee = widened ? undefined : params.assignee
  const mine =
    assignee === undefined ? undefined : eq(task.assigneeId, assignee)

  const openWhere = and(isNull(task.doneAt), mine, linked)
  const at = cursor === undefined ? null : decodeCursor(cursor)
  const rows =
    tab === 'open'
      ? yield* query(() =>
          selectTasks()
            .where(openWhere)
            .orderBy(asc(task.dueDate), asc(task.createdAt), asc(task.id)),
        )
      : cursor !== undefined && at === null
        ? // A cursor this read did not write reads nothing rather than
          // page one again.
          []
        : yield* query(() =>
            selectTasks()
              .where(
                and(
                  isNotNull(task.doneAt),
                  mine,
                  linked,
                  at === null
                    ? undefined
                    : sql`(${task.doneAt}, ${task.id}) < (${at.at}::timestamptz, ${at.id}::uuid)`,
                ),
              )
              .orderBy(desc(task.doneAt), desc(task.id))
              .limit(DONE_WINDOW + 1),
          )
  const more = tab === 'done' && rows.length > DONE_WINDOW
  const page = more ? rows.slice(0, DONE_WINDOW) : rows
  const last = page.at(-1)
  const nextCursor =
    more && last !== undefined && last.doneAtText !== null
      ? encodeCursor({ at: last.doneAtText, id: last.id })
      : null
  // A closed task past the first page is fetched by id and appended: it is
  // older than every row the page holds, so newest first still reads true.
  const outside =
    tab === 'done' &&
    focused !== undefined &&
    !page.some((t) => t.id === focused.id)
      ? yield* query(() =>
          selectTasks().where(eq(task.id, focused.id)).limit(1),
        )
      : []
  const all = [...page, ...outside]

  const openCount =
    tab === 'open'
      ? all.length
      : ((yield* query(() =>
          db.select({ n: count() }).from(task).where(openWhere),
        )).at(0)?.n ?? 0)
  const [anyTask, members] = yield* Effect.all([
    query(() => db.select({ id: task.id }).from(task).limit(1)),
    query(() => db.select({ n: count() }).from(user)),
  ])
  const scope: TaskScope | null =
    about === undefined
      ? null
      : ((yield* query(() =>
          db
            .select({
              id: entity.id,
              name: entity.canonicalName,
              kind: entity.kind,
            })
            .from(entity)
            // Only a kind a task can be about is named: a note's id must
            // not read its title back.
            .where(
              and(
                eq(entity.id, about),
                inArray(entity.kind, TASK_RECORD_KINDS),
              ),
            )
            .limit(1),
        )).at(0) ?? null)

  const links = yield* linkedEntitiesProgram(all.map((t) => t.id))
  return {
    /** The tab read: the focused task's when one was asked for. */
    tab,
    /** The read went wider than `assignee` to carry the focused task. */
    widened,
    rows: all.map((t) => ({
      id: t.id,
      content: t.content,
      dueDate: t.dueDate,
      assigneeId: t.assigneeId,
      assigneeName: t.assigneeName,
      doneAt: t.doneAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
      entities: links.get(t.id) ?? [],
    })),
    nextCursor,
    /** What the `Open n` tab prints, under the same assignee and record. */
    openCount,
    /** The workspace holds a task at all, open or done: the first run is none. */
    any: anyTask.length > 0,
    /** More than one member: the list draws `Mine · Everyone`. */
    team: (members.at(0)?.n ?? 0) > 1,
    about: scope,
    focus: focused?.id ?? null,
  }
})

/**
 * One member's open tasks with a due date, counted per day up to tomorrow:
 * the overdue ones and every day a reader's clock could call today.
 */
export const dueDaysProgram = Effect.fn('dueDaysProgram')(function* (
  assigneeId: string,
): Effect.fn.Return<Array<DueDay>, TaskQueryFailed> {
  const rows = yield* query(() =>
    db
      .select({ day: task.dueDate, n: count() })
      .from(task)
      .where(
        and(
          eq(task.assigneeId, assigneeId),
          isNull(task.doneAt),
          lte(task.dueDate, sql`current_date + 1`),
        ),
      )
      .groupBy(task.dueDate),
  )
  return rows.flatMap((r) => (r.day === null ? [] : [{ day: r.day, n: r.n }]))
})
