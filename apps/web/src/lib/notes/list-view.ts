import { Schema } from 'effect'
import { dayKey } from '@spaces/core/format'
import { caught, searchValidator } from '#/lib/search-validator'
import { monthBand, weekBand } from '#/lib/timeline/weeks'

/**
 * What the Notes page prints about its rows, as pure functions: the folder
 * tabs, the date bands, the sheet a row leads on and its filed-under lane.
 * Client-safe, so the page and the list query's test share one copy.
 */

/** The folder tabs: every note, the memos, the meetings' write-ups. */
export const NOTES_TABS = ['all', 'memos', 'write-ups'] as const
export type NotesTab = (typeof NOTES_TABS)[number]

const TAB_LABELS: Readonly<Record<NotesTab, string>> = {
  all: 'All',
  memos: 'Memos',
  'write-ups': 'Write-ups',
}

/** A tab as its folder tab reads: `Write-ups`. */
export const notesTabLabel = (tab: NotesTab): string => TAB_LABELS[tab]

/**
 * The Notes page's address: the open tab (`?tab=memos`), absent on `All` so
 * the plain address stays `/notes`. A hand-typed tab it does not know lands
 * on `All`, not on an error.
 */
const NotesSearch = Schema.Struct({
  tab: caught(Schema.Literals(['memos', 'write-ups'])),
})

export const notesSearch = searchValidator(NotesSearch)

/**
 * The sheet a row leads on: a meeting's write-up (it holds the recorder's
 * logo or the meeting's mark), else a memo's solid ink sheet, else a note's
 * ruled one. A memo that writes up a meeting reads as the write-up.
 */
export type NoteSheet = 'note' | 'memo' | 'write-up'

export function noteSheet(row: {
  readonly kind: 'note' | 'memo'
  readonly writeUp: boolean
}): NoteSheet {
  return row.writeUp ? 'write-up' : row.kind
}

/** A record or a space a note is filed under. */
export type NoteFiling = {
  readonly id: string
  readonly name: string
  readonly kind: 'record' | 'space'
}

/**
 * The filed-under lane: the first record or space and how many more, or
 * null for a note filed under nothing (`Unfiled`).
 */
export function filedLane(
  filed: ReadonlyArray<NoteFiling>,
): { readonly name: string; readonly more: number } | null {
  const first = filed.at(0)
  return first === undefined
    ? null
    : { name: first.name, more: filed.length - 1 }
}

export type NotesBand<T> = {
  /** Stable across renders: `this-week`, `last-week`, `2026-09`. */
  readonly key: string
  /** As the band prints it, before the caps: `This week`, `October`. */
  readonly label: string
  readonly rows: Array<T>
}

/**
 * The rows in their date bands by the day each was last edited: `This
 * week`, `Last week`, then one band per month (with its year when not
 * `today`'s). Rows arrive newest first and keep their order, so a band is
 * a run of rows; an edit the reader's clock calls tomorrow is this week's.
 */
export function notesBands<T extends { readonly updatedAt: string }>(
  rows: ReadonlyArray<T>,
  today: string,
): Array<NotesBand<T>> {
  const out: Array<NotesBand<T>> = []
  for (const row of rows) {
    const week = weekBand(row.updatedAt, today)
    const month = dayKey(row.updatedAt).slice(0, 7)
    const [key, label] =
      week === 'Earlier'
        ? [month, monthBand(month, today)]
        : week === 'Last week'
          ? ['last-week', week]
          : ['this-week', 'This week']
    const last = out.at(-1)
    if (last?.key === key) last.rows.push(row)
    else out.push({ key, label, rows: [row] })
  }
  return out
}
