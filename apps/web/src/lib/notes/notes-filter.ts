import { Schema } from 'effect'
import { tokens } from '#/lib/list/address'

/**
 * What the Notes page can be narrowed and arranged by, as data: the facets'
 * values and labels, the groupings and sorts, and the address's spelling of
 * each. Client-safe, so the page, the list query and its test share one
 * copy; the SQL that applies them is `notes-filter-sql`.
 */

/** `Visible to`: a shared note or a private one. */
export const NOTES_VISIBLE = ['workspace', 'private'] as const
export type NotesVisible = (typeof NOTES_VISIBLE)[number]

/**
 * `Has`: pending action items, a file mentioned in its text, or a mention
 * of the reader's own person record.
 */
export const NOTES_HAS = ['items', 'files', 'mentions'] as const
export type NotesHas = (typeof NOTES_HAS)[number]

export const NOTES_GROUPS = [
  'date',
  'record',
  'author',
  'kind',
  'none',
] as const
export type NotesGroup = (typeof NOTES_GROUPS)[number]

export const NOTES_SORTS = ['newest', 'oldest', 'edited', 'title'] as const
export type NotesSort = (typeof NOTES_SORTS)[number]

export const VISIBLE_LABELS: Readonly<Record<NotesVisible, string>> = {
  workspace: 'Workspace',
  private: 'Only me',
}

export const HAS_LABELS: Readonly<Record<NotesHas, string>> = {
  items: 'Action items',
  files: 'Files',
  mentions: 'Mentions of me',
}

export const GROUP_LABELS: Readonly<Record<NotesGroup, string>> = {
  date: 'Date',
  record: 'Record',
  author: 'Written by',
  kind: 'Kind',
  none: 'None',
}

export const SORT_LABELS: Readonly<Record<NotesSort, string>> = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  edited: 'Last edited',
  title: 'Title',
}

/** The arrange menu's own label: `By record`, `Not grouped`. */
export const arrangeLabel = (group: NotesGroup): string =>
  group === 'none'
    ? 'Not grouped'
    : group === 'author'
      ? 'By author'
      : `By ${GROUP_LABELS[group].toLowerCase()}`

/**
 * The day a sort reads and the date bands follow: the day a note was
 * written for `Newest first` and `Oldest first`, else its last edit.
 */
export const sortReadsWritten = (sort: NotesSort): boolean =>
  sort === 'newest' || sort === 'oldest'

/** The filters that are on. Facets are ANDed; the values inside one are ORed. */
export type NotesFilters = {
  /** A record or space it is filed under directly. */
  readonly under: string | null
  /** Filed under nothing; ORed with `under`, one facet. */
  readonly unfiled: boolean
  /** The member who wrote it. */
  readonly by: string | null
  /** Written by the reader; ORed with `by`, one facet. */
  readonly mine: boolean
  readonly visible: ReadonlyArray<NotesVisible>
  readonly has: ReadonlyArray<NotesHas>
}

/** The facets, by the keys the counts and the panel name them. */
export type NotesFacet = 'under' | 'by' | 'visible' | 'has'

export const NO_NOTES_FILTERS: NotesFilters = {
  under: null,
  unfiled: false,
  by: null,
  mine: false,
  visible: [],
  has: [],
}

const uuid = Schema.String.check(Schema.isUUID())

/** The list query's filters at the server-fn boundary. */
export const NotesFiltersSchema = Schema.Struct({
  under: Schema.NullOr(uuid),
  unfiled: Schema.Boolean,
  by: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
  mine: Schema.Boolean,
  visible: Schema.Array(Schema.Literals(NOTES_VISIBLE)),
  has: Schema.Array(Schema.Literals(NOTES_HAS)),
})

/** How many filters are on: the `Filter 2` count. */
export function notesFiltersOn(f: NotesFilters): number {
  return (
    (f.under === null ? 0 : 1) +
    (f.unfiled ? 1 : 0) +
    (f.by === null ? 0 : 1) +
    (f.mine ? 1 : 0) +
    f.visible.length +
    f.has.length
  )
}

/**
 * The filters as the address spells them: one comma list per facet, each
 * absent when empty, so `/notes` stays plain. `under` holds the record's or
 * space's id and the `unfiled` token; `by` a member's id and the `me` token.
 */
export type NotesFiltersAddress = {
  readonly under?: string | undefined
  readonly by?: string | undefined
  readonly vis?: string | undefined
  readonly has?: string | undefined
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The address read as filters; an unknown token is dropped, not an error. */
export function notesFiltersOf(address: NotesFiltersAddress): NotesFilters {
  const under = (address.under ?? '').split(',')
  const by = (address.by ?? '').split(',').map((t) => t.trim())
  return {
    under: under.find((t) => UUID.test(t))?.toLowerCase() ?? null,
    unfiled: under.includes('unfiled'),
    by: by.find((t) => t !== '' && t !== 'me') ?? null,
    mine: by.includes('me'),
    visible: tokens(address.vis, NOTES_VISIBLE),
    has: tokens(address.has, NOTES_HAS),
  }
}

const list = (values: ReadonlyArray<string>): string | undefined =>
  values.length === 0 ? undefined : values.join(',')

/** Filters as the address spells them; every empty facet is `undefined`. */
export function notesAddressOf(f: NotesFilters): {
  under: string | undefined
  by: string | undefined
  vis: string | undefined
  has: string | undefined
} {
  return {
    under: list([
      ...(f.under === null ? [] : [f.under]),
      ...(f.unfiled ? ['unfiled'] : []),
    ]),
    by: list([...(f.by === null ? [] : [f.by]), ...(f.mine ? ['me'] : [])]),
    vis: list(f.visible),
    has: list(f.has),
  }
}
