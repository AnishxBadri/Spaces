import { useId } from 'react'
import type { ReactNode } from 'react'
import { ChevronDown, StarFilled } from '../icons'
import { Band } from '../ledger-section'
import type { NotesListRow } from '#/lib/notes/list-rows'
import type { NotesTray as Tray } from '#/lib/notes/tray'
import { cn } from '#/lib/utils'

/**
 * The Notes folder's first band and its tray of leaves: `Recent` when the
 * reader has starred nothing under the tab, else `★ Starred n`; one row of
 * four leaves, and past four stars `Show all` at the band's right end,
 * unfolding the rest in place in rows of four.
 * - It scrolls away with the rows: the band does not stick.
 * - The columns shrink below a leaf's 310px when the pane is narrower, so
 *   the row stays four.
 */
export function NotesTray({
  tray,
  open,
  onOpenChange,
  leaf,
}: {
  tray: Tray<NotesListRow>
  /** Whether the stars past the first row show. */
  open: boolean
  onOpenChange: (open: boolean) => void
  leaf: (row: NotesListRow) => ReactNode
}) {
  const leavesId = useId()
  const starred = tray.band === 'starred'
  const more = tray.more.length > 0
  return (
    <section
      aria-label={starred ? 'Starred' : 'Recent'}
      data-notes-tray={tray.band}
    >
      <Band
        label={
          starred ? (
            <span className="flex items-center gap-2">
              <StarFilled
                aria-hidden
                className="size-3 shrink-0 text-primary"
              />
              Starred
              <span className="tabular">{tray.starred}</span>
            </span>
          ) : (
            'Recent'
          )
        }
        link={
          more ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={leavesId}
              data-tray-show-all
              onClick={() => onOpenChange(!open)}
              className="focus-ring flex items-center gap-1 rounded-md text-foreground"
            >
              {open ? 'Show less' : 'Show all'}
              <ChevronDown
                aria-hidden
                className={cn('size-4 shrink-0', open && 'rotate-180')}
              />
            </button>
          ) : null
        }
      />
      <ol
        id={leavesId}
        className="grid grid-cols-[repeat(4,minmax(0,310px))] gap-3 border-b border-hairline bg-bone px-3 pt-3 pb-4.5"
      >
        {tray.leaves.map(leaf)}
        {open ? tray.more.map(leaf) : null}
      </ol>
    </section>
  )
}
