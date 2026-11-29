import { Effect } from 'effect'
import { and, asc, count, eq, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { task } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import { TASK_DUE } from './filter'
import type { TaskDue } from './filter'
import {
  dueSql,
  fromWriteUpSql,
  noRecordSql,
  tabSql,
  taskFilterConditions,
  taskSearchSql,
} from './filter-sql'
import type { TaskFacet } from './filter-sql'
import { TaskQueryFailed, tasksFiltersOfQuery } from './list'
import type { TasksQuery } from './list'

/**
 * The Tasks Filter panel's counts. Each chip is counted under the open tab,
 * `Mine · Everyone`, the search and every other facet's filters, with its
 * own facet off: the number it prints is the number of rows the list shows
 * once it alone is on in its facet. Read when the panel opens, never with
 * the list.
 */

/** A member as a picker lists them, with the tasks they would leave. */
export type TaskFacetMember = {
  readonly id: string
  readonly name: string
  readonly count: number
}

export type TaskFacets = {
  /** The `No record` chip's. */
  readonly noRecord: number
  /** Open's `Due` chips; zero on Done, which has no such row. */
  readonly due: Readonly<Record<TaskDue, number>>
  /** Every member, with the tasks assigned to them: `Assigned to`'s rows. */
  readonly assignees: ReadonlyArray<TaskFacetMember>
  /** Every member, with the tasks they made: `Made by`'s rows. */
  readonly makers: ReadonlyArray<TaskFacetMember>
  /** The `From a write-up` chip's. */
  readonly fromWriteUp: number
  /** The foot's `12 of 12`: what the filters leave, of the tab and search. */
  readonly shown: number
  readonly total: number
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TaskQueryFailed({ cause }),
  })

export const taskFacetsProgram = Effect.fn('taskFacetsProgram')(function* (
  params: Omit<TasksQuery, 'cursor' | 'focus'>,
): Effect.fn.Return<TaskFacets, TaskQueryFailed> {
  const { tab } = params
  const today = params.today ?? new Date().toISOString().slice(0, 10)
  const filters = tasksFiltersOfQuery(params)
  const scope = and(
    tabSql(tab),
    params.assignee === undefined
      ? undefined
      : eq(task.assigneeId, params.assignee),
    taskSearchSql(params.q ?? '') ?? undefined,
  )
  const where = (except: TaskFacet | null, extra?: SQL) =>
    and(scope, ...taskFilterConditions(filters, { tab, today }, except), extra)
  const counted = (w: SQL | undefined) =>
    query(() => db.select({ n: count() }).from(task).where(w)).pipe(
      Effect.map((r) => r.at(0)?.n ?? 0),
    )
  // `group by 1`: the select's column, whichever member column it is.
  const byMember = (column: SQL<string>, except: TaskFacet) =>
    query(() =>
      db
        .select({ id: column, n: count() })
        .from(task)
        .where(where(except))
        .groupBy(sql`1`),
    )
  const [noRecord, fromWriteUp, due, assigned, made, members, shown, total] =
    yield* Effect.all([
      counted(where('about', noRecordSql)),
      counted(where('madeBy', fromWriteUpSql)),
      tab === 'open'
        ? Effect.all(
            TASK_DUE.map((d) =>
              counted(where('due', dueSql(d, today))).pipe(
                Effect.map((n) => [d, n] as const),
              ),
            ),
          )
        : Effect.succeed(TASK_DUE.map((d) => [d, 0] as const)),
      byMember(sql<string>`${task.assigneeId}`, 'assignedTo'),
      byMember(sql<string>`${task.createdBy}`, 'madeBy'),
      query(() =>
        db
          .select({ id: user.id, name: user.name })
          .from(user)
          .orderBy(asc(user.name)),
      ),
      counted(where(null)),
      counted(scope),
    ])
  const withCounts = (
    rows: ReadonlyArray<{ id: string; n: number }>,
  ): Array<TaskFacetMember> =>
    members.map((m) => ({
      id: m.id,
      name: m.name,
      count: rows.find((r) => r.id === m.id)?.n ?? 0,
    }))
  const dueCounts: Record<TaskDue, number> = {
    overdue: 0,
    today: 0,
    week: 0,
    nodate: 0,
  }
  for (const [d, n] of due) dueCounts[d] = n
  return {
    noRecord,
    due: dueCounts,
    assignees: withCounts(assigned),
    makers: withCounts(made),
    fromWriteUp,
    shown,
    total,
  }
})
