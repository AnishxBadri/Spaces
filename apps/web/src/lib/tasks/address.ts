/**
 * The Tasks page's filters as its address keys, client-safe. One field
 * today, `about`, the record the list is narrowed to (`?about=<entity
 * id>`); the Filter panel adds its fields here, each absent at its default.
 * An older link's `?record=` reads as `about`.
 */

export type TasksFilters = {
  /** The record the list is about; null for every task. */
  readonly about: string | null
}

export const NO_TASK_FILTERS: TasksFilters = { about: null }

/** The filters an address holds. */
export function tasksFiltersOf(search: {
  readonly about?: string | undefined
  readonly record?: string | undefined
}): TasksFilters {
  return { about: search.about ?? search.record ?? null }
}

/** The address keys for `filters`, the old `record` key dropped. */
export function tasksAddressOf(filters: TasksFilters): {
  about: string | undefined
  record: undefined
} {
  return { about: filters.about ?? undefined, record: undefined }
}
