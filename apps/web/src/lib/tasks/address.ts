import { dueTokens } from './filter'
import type { TaskGroup, TaskSort, TasksFilters } from './filter'

/**
 * The Tasks page's filters and arrangement as its address keys, client-safe,
 * each absent at its default so `/tasks` stays plain: `about` (an entity
 * id), `norecord`, `assigned` and `by` (member ids), `due` (a comma list),
 * `writeup`, `group` and `sort`. An older link's `?record=` reads as `about`.
 */

/** The filter keys an address may hold, as `tasksSearch` validates them. */
export type TasksFiltersAddress = {
  readonly about?: string | undefined
  readonly record?: string | undefined
  readonly norecord?: boolean | undefined
  readonly assigned?: string | undefined
  readonly due?: string | undefined
  readonly by?: string | undefined
  readonly writeup?: boolean | undefined
}

const member = (raw: string | undefined): string | null => {
  const id = raw?.trim() ?? ''
  return id === '' ? null : id
}

/** The filters an address holds; an unknown `due` token is dropped, not an error. */
export function tasksFiltersOf(search: TasksFiltersAddress): TasksFilters {
  return {
    about: search.about ?? search.record ?? null,
    noRecord: search.norecord === true,
    assignedTo: member(search.assigned),
    due: dueTokens(search.due),
    madeBy: member(search.by),
    fromWriteUp: search.writeup === true,
  }
}

/** The address keys for `filters`, the old `record` key dropped. */
export function tasksAddressOf(filters: TasksFilters): {
  about: string | undefined
  record: undefined
  norecord: true | undefined
  assigned: string | undefined
  due: string | undefined
  by: string | undefined
  writeup: true | undefined
} {
  return {
    about: filters.about ?? undefined,
    record: undefined,
    norecord: filters.noRecord ? true : undefined,
    assigned: filters.assignedTo ?? undefined,
    due: filters.due.length === 0 ? undefined : filters.due.join(','),
    by: filters.madeBy ?? undefined,
    writeup: filters.fromWriteUp ? true : undefined,
  }
}

/** The arrangement an address holds: due-day bands, soonest first, by default. */
export function tasksArrangeOf(search: {
  readonly group?: TaskGroup | undefined
  readonly sort?: TaskSort | undefined
}): { group: TaskGroup; sort: TaskSort } {
  return { group: search.group ?? 'due', sort: search.sort ?? 'soonest' }
}
