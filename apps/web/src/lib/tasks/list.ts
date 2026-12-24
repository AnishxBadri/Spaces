import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  sql,
} from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { entity, note, objectDef } from '@spaces/db/schema'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import { DONE_WINDOW } from './bands'
import type { TasksTab } from './bands'
import type { DueDay } from './due'
import type { TaskDue, TaskSort, TasksFilters } from './filter'
import {
  dueBetweenSql,
  tabSql,
  taskFilterConditions,
  taskSearchSql,
} from './filter-sql'
import { TASK_RECORD_KINDS } from './kinds'
import type { TaskWriteUp } from './write-up'

/**
 * The /tasks read, outside the server-fn barrel so a test can run it without
 * a request — `listTasks` is the request half only. One tab at a time, for
 * one params object: a filter, the search or a sort is another field on
 * it, never another argument.
 *
 * Open is every open task the filters leave, in the sort's order. Done is a
 * log read 50 at a time, newest closed first whatever the sort, by a cursor
 * of `(done_at, id)`, so a page never repeats or skips a row. A Cmd-K hit routes to `/tasks?task=<id>`, and a
 * task closed long ago falls outside the first page, so `focus` names a task
 * the page must carry regardless.
 */

export class TaskQueryFailed extends Schema.TaggedError<TaskQueryFailed>()(
  'TaskQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.tasks
}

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
  sourceNoteId: task.sourceNoteId,
  // Postgres's own print of the instant: a cursor built from it loses no
  // precision on the way back, which a JS `Date` would.
  doneAtText: sql<string | null>`${task.doneAt}::text`,
}

/** The list read's one params object. */
export type TasksQuery = {
  tab: TasksTab
  /** `Mine`: the reader's tasks; undefined is everyone's. */
  assignee?: string | undefined
  /** Only the tasks about this record. */
  about?: string | undefined
  /** Only the tasks about no record; ORed with `about`. */
  noRecord?: boolean | undefined
  /** `Assigned to`: one member's tasks, ANDed with `assignee`. */
  assignedTo?: string | undefined
  /** `Due`, on Open only: any of these, against `today`. */
  due?: ReadonlyArray<TaskDue> | undefined
  /** On Open only: the tasks due from one day through another, ANDed with `due`. */
  dueBetween?: { from: string; to: string } | undefined
  /** The reader: a task names its write-up only to someone who may read it. */
  reader?: string | undefined
  /** `Made by`: the member who made the task. */
  madeBy?: string | undefined
  /** `From a write-up`: the tasks made from an action item; ORed with `madeBy`. */
  fromWriteUp?: boolean | undefined
  /** The search over the tasks' words. */
  q?: string | undefined
  /** Open's order; Done is always newest closed first. */
  sort?: TaskSort | undefined
  /** The reader's day, `YYYY-MM-DD`, that `Due` is counted against. */
  today?: string | undefined
  /** Done's next page, from the page before; absent for the first. */
  cursor?: string | undefined
  /**
   * Done only: rows passed over before the window, in its order, for a
   * caller that pages by count rather than by cursor. Open reads whole.
   */
  skip?: number | undefined
  /**
   * A task the first page must carry. It decides the tab, and widens the
   * read to everyone when `assignee` would hide it.
   */
  focus?: string | undefined
}

/** The filters a params object names, as the SQL helpers take them. */
export const tasksFiltersOfQuery = (params: TasksQuery): TasksFilters => ({
  about: params.about ?? null,
  noRecord: params.noRecord === true,
  assignedTo: params.assignedTo ?? null,
  due: params.due ?? [],
  madeBy: params.madeBy ?? null,
  fromWriteUp: params.fromWriteUp === true,
})

/** Open's order under a sort; ties fall to the task made first. */
const openOrder = (sort: TaskSort) => {
  switch (sort) {
    case 'soonest':
      // Ascending puts a dateless task last, which is where it belongs.
      return [asc(task.dueDate), asc(task.createdAt), asc(task.id)]
    case 'latest':
      return [
        sql`${task.dueDate} desc nulls last`,
        asc(task.createdAt),
        asc(task.id),
      ]
    case 'newest':
      return [desc(task.createdAt), desc(task.id)]
  }
}

/** The server's own day, for a caller that names none. */
const serverToday = () => new Date().toISOString().slice(0, 10)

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

/** The note's entity, aliased `e` because `canReadNoteSql` reads `e`. */
const noteEntity = alias(entity, 'e')

/**
 * The write-ups among `noteIds` the reader may read, by id. A note made
 * private since, or deleted, is absent: nothing names it or opens it.
 */
export const readableWriteUpsProgram = Effect.fn('readableWriteUpsProgram')(
  function* (
    noteIds: ReadonlyArray<string>,
    readerId: string,
  ): Effect.fn.Return<Map<string, TaskWriteUp>, TaskQueryFailed> {
    const ids = [...new Set(noteIds)]
    if (ids.length === 0) return new Map<string, TaskWriteUp>()
    const rows = yield* query(() =>
      db
        .select({ id: note.entityId, title: note.title })
        .from(note)
        .innerJoin(noteEntity, eq(noteEntity.id, note.entityId))
        .where(and(inArray(note.entityId, ids), canReadNoteSql(readerId))),
    )
    return new Map(
      rows.map((r) => [r.id, { id: r.id, title: r.title || 'Untitled' }]),
    )
  },
)

/**
 * Each task's write-up as `readerId` may see it, by task id: null for a
 * task made any other way and for one the reader may not read. Without a
 * reader, none is named.
 */
export const taskWriteUpsProgram = Effect.fn('taskWriteUpsProgram')(function* (
  rows: ReadonlyArray<{ id: string; sourceNoteId: string | null }>,
  readerId: string | undefined,
): Effect.fn.Return<Map<string, TaskWriteUp | null>, TaskQueryFailed> {
  const notes =
    readerId === undefined
      ? new Map<string, TaskWriteUp>()
      : yield* readableWriteUpsProgram(
          rows.flatMap((r) =>
            r.sourceNoteId === null ? [] : [r.sourceNoteId],
          ),
          readerId,
        )
  return new Map(
    rows.map((r) => [
      r.id,
      r.sourceNoteId === null ? null : (notes.get(r.sourceNoteId) ?? null),
    ]),
  )
})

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
  const today = params.today ?? serverToday()
  const filters = tasksFiltersOfQuery(params)
  const searched = taskSearchSql(params.q ?? '')

  // A focused task picks the tab it lives in and, when the assignee would
  // hide it, the whole team. A task the filters or the search leave out,
  // or an unknown id, focuses nothing. `Due` is Open's, so it cannot rule
  // on a task that may be closed.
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
            .where(
              and(
                eq(task.id, focus),
                ...taskFilterConditions(filters, { tab: 'done', today }),
                searched ?? undefined,
              ),
            )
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

  const between = params.dueBetween
  const narrowedTo = (on: TasksTab) => [
    ...taskFilterConditions(filters, { tab: on, today }),
    on === 'open' && between !== undefined
      ? dueBetweenSql(between.from, between.to)
      : undefined,
  ]
  const tabWhere = and(tabSql(tab), mine)
  const listWhere = and(tabWhere, ...narrowedTo(tab), searched ?? undefined)
  // `Open n` follows the filters but not the search, as Files' tabs do: the
  // search narrows the tab that is open, never the count of the other.
  const openWhere = and(tabSql('open'), mine, ...narrowedTo('open'))
  const at = cursor === undefined ? null : decodeCursor(cursor)
  const rows =
    tab === 'open'
      ? yield* query(() =>
          selectTasks()
            .where(listWhere)
            .orderBy(...openOrder(params.sort ?? 'soonest')),
        )
      : cursor !== undefined && at === null
        ? // A cursor this read did not write reads nothing rather than
          // page one again.
          []
        : yield* query(() =>
            selectTasks()
              .where(
                and(
                  listWhere,
                  at === null
                    ? undefined
                    : sql`(${task.doneAt}, ${task.id}) < (${at.at}::timestamptz, ${at.id}::uuid)`,
                ),
              )
              .orderBy(desc(task.doneAt), desc(task.id))
              .limit(DONE_WINDOW + 1)
              .offset(params.skip ?? 0),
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

  const counted = (where: SQL | undefined) =>
    query(() => db.select({ n: count() }).from(task).where(where)).pipe(
      Effect.map((r) => r.at(0)?.n ?? 0),
    )
  // Open reads whole, so its rows are their own count while nothing but
  // the filters narrows them.
  const [openCount, shown, total] = yield* Effect.all([
    tab === 'open' && searched === null
      ? Effect.succeed(all.length)
      : counted(openWhere),
    tab === 'open' ? Effect.succeed(all.length) : counted(listWhere),
    counted(tabWhere),
  ])
  const memberIds = [filters.assignedTo, filters.madeBy].flatMap((id) =>
    id === null ? [] : [id],
  )
  const [anyTask, members, named] = yield* Effect.all([
    query(() => db.select({ id: task.id }).from(task).limit(1)),
    query(() => db.select({ n: count() }).from(user)),
    memberIds.length === 0
      ? Effect.succeed([])
      : query(() =>
          db
            .select({ id: user.id, name: user.name })
            .from(user)
            .where(inArray(user.id, memberIds)),
        ),
  ])
  const nameOf = (id: string | null) =>
    id === null ? null : (named.find((m) => m.id === id)?.name ?? null)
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

  const [links, writeUps] = yield* Effect.all([
    linkedEntitiesProgram(all.map((t) => t.id)),
    taskWriteUpsProgram(all, params.reader),
  ])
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
      writeUp: writeUps.get(t.id) ?? null,
    })),
    nextCursor,
    /** What the `Open n` tab prints: the filters, not the search. */
    openCount,
    /** The tab's tasks the filters and the search leave, every page counted. */
    shown,
    /** The tab's tasks under `Mine · Everyone` alone: the foot's `of 12`. */
    total,
    /** The workspace holds a task at all, open or done: the first run is none. */
    any: anyTask.length > 0,
    /** More than one member: the list draws `Mine · Everyone`. */
    team: (members.at(0)?.n ?? 0) > 1,
    about: scope,
    /** The members `Assigned to` and `Made by` name, for their chips. */
    named: {
      assignedTo: nameOf(filters.assignedTo),
      madeBy: nameOf(filters.madeBy),
    },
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
