import { heldDecisions } from '#/lib/held-decisions'
import { acceptSuggestion, rejectSuggestion } from '#/lib/server-fns'
import { tasksChanged } from '#/lib/tasks/window'
import { ITEM_SKIPPED, taskAddedLabel } from '#/lib/tasks/write-up'

/**
 * `Add task` and `Skip` on an action item, the same on Tasks and in a
 * meeting as on Today: each is held for its undo window under the
 * suggestion's id, so the row leaves at once, `Undo` inside the hold writes
 * nothing, and a decision held here is hidden on every other surface. The
 * accept and the reject are the suggestion's own, so a skip anywhere is a
 * skip everywhere.
 */

/** What an item's decision reads off it. */
export type DecidedItem = { readonly id: string; readonly due: string | null }

/** `Add task`: the write-up author's task, once the hold runs out. */
export function addActionItem(
  item: DecidedItem,
  today: string,
  after: () => void,
): void {
  heldDecisions.hold(item.id, {
    decision: { verb: 'accept', id: item.id },
    label: taskAddedLabel(item.due, today),
    commit: async () => {
      await acceptSuggestion({ data: { id: item.id } })
      tasksChanged({ kind: 'changed', id: item.id })
      after()
    },
  })
}

/** `Skip`: the item is closed for good once the hold runs out. */
export function skipActionItem(item: DecidedItem, after: () => void): void {
  heldDecisions.hold(item.id, {
    decision: { verb: 'dismiss', id: item.id },
    label: ITEM_SKIPPED,
    commit: async () => {
      await rejectSuggestion({ data: { id: item.id } })
      after()
    },
  })
}
