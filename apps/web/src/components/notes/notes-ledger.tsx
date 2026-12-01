import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { useClock } from '../clock'
import { Band } from '../ledger-section'
import { ListFoot } from '../table/list-foot'
import { FolderBody } from '../ui/tabs'
import { NotesRow } from './notes-row'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { notesBands } from '#/lib/notes/list-view'

/**
 * The Notes page's folder body: the tray's place, then the date bands
 * (`This week`, `Last week`, a band per month) by the day each note was
 * last edited, the rows scrolling inside the folder while the foot
 * (`43 notes`) holds its bottom. A band sticks under the tab bar while its
 * rows scroll under it.
 * - From `md` the rows scroll here; below it the page scrolls as a phone
 *   expects, and nothing sticks.
 */
export function NotesLedger({
  rows,
  tray,
  rowTrail,
  labelledBy,
  empty,
}: {
  rows: ReadonlyArray<NotesListRow>
  /** Over the first band, scrolling away with the rows. */
  tray?: ReactNode
  /** A row's hover controls, in its last lane. */
  rowTrail?: ((row: NotesListRow) => ReactNode) | undefined
  /** The ids that name the list: the page's title and the open tab. */
  labelledBy: string
  /** What the folder says when the tab holds nothing. */
  empty: string
}) {
  const { today } = useClock()
  const bands = useMemo(() => notesBands(rows, today), [rows, today])

  return (
    <FolderBody className="min-h-0 flex-1">
      <div
        role="region"
        aria-labelledby={labelledBy}
        data-notes-ledger
        className="md:min-h-0 md:flex-1 md:overflow-y-auto"
      >
        {tray}
        {rows.length === 0 ? (
          <p
            data-list-state="none"
            className="flex h-ledger-row items-center border-b border-rule px-(--inset) text-ui text-graphite"
          >
            {empty}
          </p>
        ) : null}
        {bands.map((band) => (
          <section
            key={band.key}
            aria-label={band.label}
            data-notes-band={band.key}
          >
            <Band label={band.label} className="md:sticky md:top-0 md:z-10" />
            <ol>
              {band.rows.map((row) => (
                <NotesRow key={row.id} row={row} trail={rowTrail?.(row)} />
              ))}
            </ol>
          </section>
        ))}
      </div>
      <ListFoot
        folder
        {...(rows.length === 0
          ? {}
          : {
              words: `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'note' : 'notes'}`,
            })}
      />
    </FolderBody>
  )
}
