import { eq, isNull, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import type { TaskDue, TasksFilters } from './filter'
import type { TasksTab } from './bands'

/**
 * The Tasks page's search and filters as SQL over `task`, so the list read
 * and the panel's counts narrow by one copy. User text reaches the
 * statement only as a bound parameter.
 */

/** The panel's facets, by the keys its counts name them. */
export type TaskFacet = 'about' | 'assignedTo' | 'due' | 'madeBy'

/** The tasks linked to this record. */
export const aboutRecordSql = (id: string): SQL =>
  sql`exists (select 1 from ${taskEntity} where ${taskEntity.taskId} = ${task.id} and ${taskEntity.entityId} = ${id})`

/** The tasks linked to no record at all. */
export const noRecordSql = sql`not exists (select 1 from ${taskEntity} where ${taskEntity.taskId} = ${task.id})`

/** The tasks made from a write-up's action item, while the write-up lives. */
export const fromWriteUpSql = sql`(${task.sourceNoteId} is not null)`

/**
 * One `Due` chip against the reader's day. `This week` is the days after
 * today through Sunday, as the `This week` band holds them.
 */
export function dueSql(value: TaskDue, today: string): SQL {
  const day = sql`${today}::date`
  switch (value) {
    case 'overdue':
      return sql`(${task.dueDate} < ${day})`
    case 'today':
      return sql`(${task.dueDate} = ${day})`
    case 'week':
      return sql`(${task.dueDate} > ${day} and ${task.dueDate} <= ${day} + ((7 - extract(isodow from ${day})::int) % 7))`
    case 'nodate':
      return sql`(${task.dueDate} is null)`
  }
}

/** The tasks due on a day from `from` through `to`, both included. */
export const dueBetweenSql = (from: string, to: string): SQL =>
  sql`(${task.dueDate} between ${from}::date and ${to}::date)`

/**
 * The search as a prefix query over `tsv`: each word the reader typed must
 * begin a word of the task, so `ohm` finds `Ohm Grid` while it is typed.
 * Only letters and digits reach the query, so nothing typed is read as
 * tsquery syntax; null when nothing searchable was typed.
 */
export function taskSearchSql(q: string): SQL | null {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  if (words.length === 0) return null
  const query = words.map((w) => `${w}:*`).join(' & ')
  return sql`(${task.tsv} @@ to_tsquery('english', ${query}))`
}

/**
 * The filters as conditions, each facet one entry, `except` left out: the
 * panel counts a facet's chips with its own facet off. `Due` reads only on
 * Open.
 */
export function taskFilterConditions(
  f: TasksFilters,
  scope: { readonly tab: TasksTab; readonly today: string },
  except: TaskFacet | null = null,
): Array<SQL | undefined> {
  const about = [
    ...(f.about === null ? [] : [aboutRecordSql(f.about)]),
    ...(f.noRecord ? [noRecordSql] : []),
  ]
  const due =
    scope.tab === 'open' ? f.due.map((d) => dueSql(d, scope.today)) : []
  const made = [
    ...(f.madeBy === null ? [] : [eq(task.createdBy, f.madeBy)]),
    ...(f.fromWriteUp ? [fromWriteUpSql] : []),
  ]
  return [
    except === 'about' || about.length === 0 ? undefined : or(...about),
    except === 'assignedTo' || f.assignedTo === null
      ? undefined
      : eq(task.assigneeId, f.assignedTo),
    except === 'due' || due.length === 0 ? undefined : or(...due),
    except === 'madeBy' || made.length === 0 ? undefined : or(...made),
  ]
}

/** Open or Done. */
export const tabSql = (tab: TasksTab): SQL =>
  tab === 'open' ? isNull(task.doneAt) : sql`${task.doneAt} is not null`
