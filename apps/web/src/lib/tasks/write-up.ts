import { formatWeekday } from '@spaces/core/format'

/**
 * A task made from a write-up's action item: the write-up as a reader may
 * see it, and what its making says. Client-safe: rows, the menu, the
 * delete confirm and the toasts read it; the read is in `list.ts`.
 */
export type TaskWriteUp = {
  readonly id: string
  /** The note's title, `Untitled` when it has none. */
  readonly title: string
}

/** `Task added · Fri 27 Nov`, or `Task added` for a dateless item. */
export function taskAddedLabel(due: string | null, today: string): string {
  return due === null
    ? 'Task added'
    : `Task added · ${formatWeekday(due, today)}`
}

/** What `Skip` on an action item says while it can be undone. */
export const ITEM_SKIPPED = 'Action item skipped'
