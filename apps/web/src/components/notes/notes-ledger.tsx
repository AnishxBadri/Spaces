import { useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useClock } from '../clock'
import { KindIcon } from '../kind-icon'
import { Band } from '../ledger-section'
import { FoldBand } from '../list/fold-band'
import { ListFoot } from '../table/list-foot'
import { FolderBody } from '../ui/tabs'
import { NotesRow } from './notes-row'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { notesBands, notesGroupBands } from '#/lib/notes/list-view'
import type { NotesGroupBand } from '#/lib/notes/list-view'
import { sortReadsWritten } from '#/lib/notes/notes-filter'
import type { NotesGroup, NotesSort } from '#/lib/notes/notes-filter'

/**
 * The Notes page's folder body: the filter chips when any are on, the
 * tray, then the bands the grouping draws (dates, records, who
 * wrote them, kinds, or none), the rows scrolling inside the folder while
 * the foot (`43 notes`) holds its bottom. A date band sticks under the tab
 * bar while its rows scroll under it.
 * - Date bands read the day the sort reads: the day a note was written for
 *   `Newest first` and `Oldest first`, else its last edit; each row's day
 *   lane reads the same day.
 * - A search is one flat list of hits, with no bands.
 * - Grouped by record, each record or space is a band that folds, with its
 *   count; a note under two stands in both, and its lane names only what
 *   the band does not. Which bands are folded lasts while the list stays
 *   grouped by record; it is not kept in the address.
 * - From `md` the rows scroll here; below it the page scrolls as a phone
 *   expects, and nothing sticks.
 */
export function NotesLedger({
  rows,
  tray,
  rowTrail,
  onRowDelete,
  onRowStar,
  head,
  group = 'date',
  sort = 'edited',
  flat = false,
  labelledBy,
  empty,
  count = rows.length,
}: {
  rows: ReadonlyArray<NotesListRow>
  /** Over the first band, scrolling away with the rows. */
  tray?: ReactNode
  /** A row's hover controls, in its last lane. */
  rowTrail?: ((row: NotesListRow) => ReactNode) | undefined
  /** `⌫` on a focused row. */
  onRowDelete?: ((row: NotesListRow) => void) | undefined
  /** `S` on a focused row. */
  onRowStar?: ((row: NotesListRow) => void) | undefined
  /** Over the rows, under the tab bar: the filters that are on. */
  head?: ReactNode
  group?: NotesGroup
  sort?: NotesSort
  /** One list with no bands: a search's hits. */
  flat?: boolean
  /** The ids that name the list: the page's title and the open tab. */
  labelledBy: string
  /** What the folder says when the tab holds nothing. */
  empty: string
  /** The foot's count: the rows, and the tray's starred notes over them. */
  count?: number
}) {
  const { today } = useClock()
  const written = sortReadsWritten(sort)
  const dayOf = (row: NotesListRow) => (written ? row.createdAt : row.updatedAt)
  const bands = useMemo(
    () =>
      flat
        ? [{ key: 'hits', label: '', kind: null, rows: [...rows] }]
        : group === 'date'
          ? notesBands(rows, today, {
              at: (row) => (written ? row.createdAt : row.updatedAt),
              oldest: sort === 'oldest',
            }).map((band) => ({ ...band, kind: null }))
          : notesGroupBands(rows, group),
    [rows, today, flat, group, written, sort],
  )
  const row = (r: NotesListRow, band?: string) => (
    <NotesRow
      key={r.id}
      row={r}
      day={dayOf(r)}
      band={band}
      trail={rowTrail?.(r)}
      onDeleteKey={onRowDelete === undefined ? undefined : () => onRowDelete(r)}
      onStarKey={onRowStar === undefined ? undefined : () => onRowStar(r)}
    />
  )

  return (
    <FolderBody className="min-h-0 flex-1">
      {head}
      <div
        role="region"
        aria-labelledby={labelledBy}
        data-notes-ledger
        className="md:min-h-0 md:flex-1 md:overflow-y-auto"
      >
        {tray}
        {/* A tray of starred notes over no rows is not an empty folder. */}
        {rows.length === 0 && (tray === undefined || tray === null) ? (
          <p
            data-list-state="none"
            className="flex h-ledger-row items-center border-b border-rule px-(--inset) text-ui text-graphite"
          >
            {empty}
          </p>
        ) : null}
        {!flat && group === 'record' ? (
          <RecordBands bands={bands} row={row} />
        ) : (
          bands.map((band) => (
            <section
              key={band.key}
              aria-label={band.label === '' ? 'Notes' : band.label}
              data-notes-band={band.key}
            >
              {band.label === '' ? null : group === 'date' ? (
                <Band
                  label={band.label}
                  className="md:sticky md:top-0 md:z-10"
                />
              ) : (
                // A group's band counts its rows; a date band never does.
                <Band
                  label={
                    <>
                      {band.label}
                      <span className="tabular ml-1.5 text-foreground">
                        {band.rows.length}
                      </span>
                    </>
                  }
                  className="md:sticky md:top-0 md:z-10"
                />
              )}
              <ol>{band.rows.map((r) => row(r))}</ol>
            </section>
          ))
        )}
      </div>
      <ListFoot
        folder
        {...(count === 0
          ? {}
          : {
              words: `${count.toLocaleString('en-US')} ${count === 1 ? 'note' : 'notes'}`,
            })}
      />
    </FolderBody>
  )
}

/** One folding band per record or space, its count every note under it. */
function RecordBands({
  bands,
  row,
}: {
  bands: ReadonlyArray<NotesGroupBand<NotesListRow>>
  row: (r: NotesListRow, band: string) => ReactNode
}) {
  const base = useId()
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  return bands.map((band) => {
    const open = !folded.has(band.key)
    const rowsId = `${base}-${band.key}`
    return (
      <section
        key={band.key}
        aria-label={band.label}
        data-notes-band={band.key}
        data-folded={!open}
      >
        <FoldBand
          label={band.label}
          count={band.rows.length}
          mark={
            band.kind === null ? null : (
              <KindIcon
                of={{ kind: band.kind, objectLabel: null, objectIcon: null }}
                className="text-graphite"
              />
            )
          }
          open={open}
          onOpenChange={(next) =>
            setFolded((prev) => {
              const out = new Set(prev)
              if (next) out.delete(band.key)
              else out.add(band.key)
              return out
            })
          }
          controls={rowsId}
        />
        <ol id={rowsId} hidden={!open}>
          {band.rows.map((r) => row(r, band.key))}
        </ol>
      </section>
    )
  })
}
