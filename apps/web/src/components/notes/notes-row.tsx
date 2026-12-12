import { Link } from '@tanstack/react-router'
import type { KeyboardEvent, ReactNode } from 'react'
import { useClock } from '../clock'
import { NoteGlyph } from './note-glyph'
import { noteBrand } from './note-mark'
import { fileDay } from '#/lib/documents/files-ledger-view'
import { useHeldView } from '#/lib/held-decisions'
import { countUnheld } from '#/lib/inbox/held'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { filedLane, noteSheet } from '#/lib/notes/list-view'

/**
 * One note on the Notes page, 56px and two lines: the sheet by kind, the
 * title over the first line of the note's own text, then fixed lanes for
 * where it is filed, the person and the day, and a last lane the row's
 * hover controls stand in.
 * - The row is one link to the note's page, glyph to day; the trailing
 *   lane sits outside it, so a control there is its own click.
 * - The person lane is blank for the reader's own shared note: only a
 *   private note (`Only you`) or someone else's names anyone.
 * - Narrower panes drop the lanes from the right of the title inward: the
 *   person below `lg`, the filing below `md`.
 * - With `onDeleteKey`, `⌫` (or Delete) on the focused row asks to delete
 *   it, and with `onStarKey`, `S` stars or unstars it; a control in the
 *   trail, or a popover it opened, keeps its own keys.
 */
export function NotesRow({
  row,
  day = row.updatedAt,
  band,
  trail,
  onDeleteKey,
  onStarKey,
}: {
  row: NotesListRow
  /** The day lane's day, ISO 8601: the one the list is sorted and banded by. */
  day?: string
  /** The record or space whose band it stands in: its lane leaves it out. */
  band?: string | undefined
  /** The hover controls, at the row's right end. */
  trail?: ReactNode
  /** `⌫` on the focused row. */
  onDeleteKey?: (() => void) | undefined
  /** `S` on the focused row. */
  onStarKey?: (() => void) | undefined
}) {
  const { now } = useClock()
  // Filed only under its band, the lane is empty; `Unfiled` is for none.
  const filed = filedLane(row.filed.filter((f) => f.id !== band))
  // An item whose `Add task` or `Skip` is still held is already gone, as on
  // the write-up, the meeting and Tasks; the commit re-reads the list before
  // the hold lets go, so the count never climbs back.
  const held = useHeldView()
  const pendingItems = countUnheld(held, row.pendingItems)
  const onKeyDown = noteKeys('[data-note-link]', {
    onDelete: onDeleteKey,
    onStar: onStarKey,
  })
  return (
    <li
      data-row
      data-note-row={row.id}
      onKeyDown={onKeyDown}
      className="group flex h-14 items-center gap-3 border-b border-rule pr-(--inset) transition-colors duration-100 ease-out-quart hover:bg-bone"
    >
      <Link
        to="/notes/$noteId"
        params={{ noteId: row.id }}
        data-note-link
        className="focus-ring-inset flex h-full min-w-0 flex-1 items-center gap-3 pl-(--inset)"
      >
        <NoteGlyph sheet={noteSheet(row)} brand={noteBrand(row.via)} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2.5">
            <span
              data-note-title
              className="min-w-0 truncate text-ui font-medium text-foreground"
            >
              {row.title}
            </span>
            {pendingItems > 0 ? (
              <span
                data-note-pending
                className="flex shrink-0 items-center gap-1.5 text-label text-graphite"
              >
                <span aria-hidden className="size-1.5 shrink-0 bg-primary" />
                {pendingItems}{' '}
                {pendingItems === 1 ? 'action item' : 'action items'}
              </span>
            ) : null}
          </span>
          {row.firstLine === '' ? null : (
            <span
              data-note-line
              className="min-w-0 truncate text-label text-graphite"
            >
              {row.firstLine}
            </span>
          )}
        </span>
        <span
          data-note-filed
          className="hidden w-55 shrink-0 items-baseline gap-2 md:flex"
        >
          {row.filed.length === 0 ? (
            <span className="text-label text-graphite">Unfiled</span>
          ) : filed === null ? null : (
            <>
              <span className="min-w-0 truncate text-label text-foreground">
                {filed.name}
              </span>
              {filed.more > 0 ? (
                <span className="shrink-0 mono text-micro text-graphite">
                  +{filed.more}
                </span>
              ) : null}
            </>
          )}
        </span>
        <span
          data-note-person
          className="hidden w-45 shrink-0 truncate text-label text-graphite lg:block"
        >
          {row.person}
        </span>
        <time
          dateTime={day}
          className="w-14 shrink-0 text-right mono text-micro whitespace-nowrap text-graphite"
        >
          {fileDay(day, now)}
        </time>
      </Link>
      <span
        data-note-trail
        className="flex w-14 shrink-0 items-center justify-end gap-2"
      >
        {trail}
      </span>
    </li>
  )
}

/**
 * A note's keys while its own link holds focus, for a row and a leaf alike:
 * `⌫` (or Delete) asks to delete it, `S` stars or unstars it. Undefined when
 * it binds neither.
 * - Only the note's own link: a portalled popover still bubbles here, and a
 *   control beside the link keeps its own keys.
 */
export function noteKeys(
  link: string,
  {
    onDelete,
    onStar,
  }: {
    onDelete?: (() => void) | undefined
    onStar?: (() => void) | undefined
  },
): ((e: KeyboardEvent<HTMLElement>) => void) | undefined {
  if (onDelete === undefined && onStar === undefined) return undefined
  return (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const run =
      e.key === 'Backspace' || e.key === 'Delete'
        ? onDelete
        : e.key === 's' || e.key === 'S'
          ? onStar
          : undefined
    if (run === undefined) return
    if (!(e.target instanceof Element) || !e.target.matches(link)) return
    if (!e.currentTarget.contains(e.target)) return
    e.preventDefault()
    run()
  }
}
