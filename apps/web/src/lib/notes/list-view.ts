import { Schema } from 'effect'
import { dayKey } from '@spaces/core/format'
import { caught, searchValidator } from '#/lib/search-validator'
import { monthBand, weekBand } from '#/lib/timeline/weeks'
import { NOTES_GROUPS, NOTES_SORTS } from './notes-filter'
import type { NotesGroup } from './notes-filter'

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
 * The Notes page's address: the open tab (`?tab=memos`), the search
 * (`?q=`), the filters as one comma list per facet (`?vis=private&by=me`,
 * read by `notesFiltersOf`), the grouping and the sort. Each is absent at
 * its default (`All`, no search, no filter, `date`, `edited`), so the plain
 * address stays `/notes`. A hand-typed value it does not know lands on the
 * default, not on an error.
 */
const NotesSearch = Schema.Struct({
  tab: caught(Schema.Literals(['memos', 'write-ups'])),
  q: caught(Schema.String.check(Schema.isMaxLength(200))),
  under: caught(Schema.String.check(Schema.isMaxLength(200))),
  by: caught(Schema.String.check(Schema.isMaxLength(200))),
  vis: caught(Schema.String.check(Schema.isMaxLength(200))),
  has: caught(Schema.String.check(Schema.isMaxLength(200))),
  group: caught(Schema.Literals(NOTES_GROUPS)),
  sort: caught(Schema.Literals(NOTES_SORTS)),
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
  /** A record's entity kind (`company`, `custom`…), or `space`: its band's icon. */
  readonly entityKind: string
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
 * The rows in their date bands by the day `at` reads (the last edit unless
 * the sort reads the day a note was written): `This week`, `Last week`,
 * then one band per month (with its year when not `today`'s). Each band
 * keeps its rows in the order they came, so a sort by title reads A to Z
 * inside each; the bands run newest first, or oldest first when `oldest`.
 * An edit the reader's clock calls tomorrow is this week's.
 */
export function notesBands<T extends { readonly updatedAt: string }>(
  rows: ReadonlyArray<T>,
  today: string,
  {
    at = (row) => row.updatedAt,
    oldest = false,
  }: { at?: (row: T) => string; oldest?: boolean } = {},
): Array<NotesBand<T>> {
  const bands = new Map<string, NotesBand<T> & { latest: string }>()
  for (const row of rows) {
    const day = at(row)
    const week = weekBand(day, today)
    const month = dayKey(day).slice(0, 7)
    const [key, label] =
      week === 'Earlier'
        ? [month, monthBand(month, today)]
        : week === 'Last week'
          ? ['last-week', week]
          : ['this-week', 'This week']
    const band = bands.get(key)
    if (band === undefined)
      bands.set(key, { key, label, rows: [row], latest: day })
    else {
      band.rows.push(row)
      if (day > band.latest) band.latest = day
    }
  }
  const out = [...bands.values()]
    .sort((x, y) => (x.latest < y.latest ? 1 : x.latest > y.latest ? -1 : 0))
    .map(({ key, label, rows: banded }) => ({ key, label, rows: banded }))
  return oldest ? out.reverse() : out
}

/** A band of a grouping that is not by date. */
export type NotesGroupBand<T> = NotesBand<T> & {
  /** A record's entity kind or `space`, for its icon; null for no icon. */
  readonly kind: string | null
}

const KIND_BANDS: ReadonlyArray<readonly [NoteSheet, string]> = [
  ['note', 'Notes'],
  ['memo', 'Memos'],
  ['write-up', 'Write-ups'],
]

/**
 * The rows in the bands a grouping draws, each keeping the rows' order: by
 * record, one band per record or space in the order its first row comes
 * (a note under two stands in both) and `Unfiled` last; by who wrote it, in
 * the same order; by kind, notes, memos, then write-ups. Ungrouped, one band
 * with no label.
 */
export function notesGroupBands<
  T extends {
    readonly kind: 'note' | 'memo'
    readonly writeUp: boolean
    readonly filed: ReadonlyArray<NoteFiling>
    readonly author: { readonly id: string; readonly name: string }
  },
>(
  rows: ReadonlyArray<T>,
  group: Exclude<NotesGroup, 'date'>,
): Array<NotesGroupBand<T>> {
  const bands: Array<NotesGroupBand<T>> = []
  const at = (key: string, label: string, kind: string | null) => {
    const found = bands.find((b) => b.key === key)
    if (found !== undefined) return found.rows
    const band: NotesGroupBand<T> = { key, label, kind, rows: [] }
    bands.push(band)
    return band.rows
  }
  if (group === 'kind') {
    for (const [key, label] of KIND_BANDS) {
      const banded = rows.filter((r) => noteSheet(r) === key)
      if (banded.length > 0) at(key, label, null).push(...banded)
    }
    return bands
  }
  for (const row of rows) {
    switch (group) {
      case 'record':
        if (row.filed.length === 0) at('unfiled', 'Unfiled', null).push(row)
        for (const f of row.filed) at(f.id, f.name, f.entityKind).push(row)
        break
      case 'author':
        at(row.author.id, row.author.name, null).push(row)
        break
      case 'none':
        at('all', '', null).push(row)
        break
    }
  }
  return bands.sort(
    (x, y) => Number(x.key === 'unfiled') - Number(y.key === 'unfiled'),
  )
}
