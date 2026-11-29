import { NoteKindIcon } from '#/components/note-kind-icon'
import { Band } from '#/components/ledger-section'
import { Button } from '#/components/ui/button'
import type { ActionItem } from '#/lib/server-fns'
import { addActionItem, skipActionItem } from './action-item-decide'

/**
 * `Action items` over Tasks › Open: the pending proposals for whoever
 * `Mine · Everyone` shows, each a pine square (no task box: it is not a
 * task yet), its words, its write-up in the records lane, then `Add task`
 * and `Skip`. Its rows are no part of `Open n`. With none pending it is
 * absent.
 */
export function ActionItemsBand({
  items,
  today,
  onWriteUp,
  onDecided,
}: {
  items: ReadonlyArray<ActionItem>
  today: string
  /** Opens the write-up the item was read from. */
  onWriteUp: (noteId: string) => void
  /** The decision landed: the band and the list read again. */
  onDecided: () => void
}) {
  if (items.length === 0) return null
  return (
    <section data-action-items aria-label="Action items">
      <Band label="Action items" />
      <ol>
        {items.map((item) => (
          <li
            key={item.id}
            data-action-item={item.id}
            className="flex h-ledger-row items-center gap-3.5 border-b border-rule px-(--inset)"
          >
            {/* The task box's lane, so the words start under the tasks'. */}
            <span className="flex w-5.5 shrink-0 justify-center pr-0.5">
              <span aria-hidden className="size-2 bg-primary" />
            </span>
            <span className="min-w-0 flex-1 truncate text-body text-foreground">
              {item.title}
            </span>
            <button
              type="button"
              onClick={() => onWriteUp(item.writeUp.id)}
              className="focus-ring hidden w-80 shrink-0 items-center gap-1.5 text-left text-label text-graphite hover:text-foreground md:flex"
            >
              <NoteKindIcon kind="note" />
              <span className="truncate">{item.writeUp.title}</span>
            </button>
            <span className="flex shrink-0 items-center justify-end gap-1 md:w-35">
              <Button
                variant="outline"
                size="sm"
                onClick={() => addActionItem(item, today, onDecided)}
              >
                Add task
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => skipActionItem(item, onDecided)}
              >
                Skip
              </Button>
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}
