import { useEffect, useState } from 'react'
import { ArrangeMenu } from '../list/arrange-menu'
import type { AppliedFilter } from '../list/filter-chips'
import { FilterControl } from '../list/filter-panel'
import type { FilterFacetRow } from '../list/filter-panel'
import { MemberPicker } from '../list/member-picker'
import { UnderPicker } from '../list/under-picker'
import { SearchField } from '../ui/search-field'
import { listNotesFacets } from '#/lib/server-fns'
import { toggled } from '#/lib/list/address'
import type { NotesTab } from '#/lib/notes/list-view'
import type { NotesFacets } from '#/lib/notes/notes-facets'
import {
  GROUP_LABELS,
  HAS_LABELS,
  NOTES_GROUPS,
  NOTES_HAS,
  NOTES_SORTS,
  NOTES_VISIBLE,
  NO_NOTES_FILTERS,
  SORT_LABELS,
  VISIBLE_LABELS,
  arrangeLabel,
  notesFiltersOn,
} from '#/lib/notes/notes-filter'
import type {
  NotesFilters,
  NotesGroup,
  NotesSort,
} from '#/lib/notes/notes-filter'

/**
 * The Notes page's facets, applied filters, arrangements and search, handed
 * to the shared list parts (`FilterControl`, `FilterChips`, `ArrangeMenu`,
 * `SearchField`) as data. The only place that knows what a Notes filter is
 * called.
 */

/** The pine square a row's pending action items lead with. */
const ITEMS_MARK = <span aria-hidden className="size-1.5 shrink-0 bg-primary" />

/**
 * `Filter n` and its panel. The chip counts are read when the panel opens,
 * and again while it stays open and the filters, the tab or the search
 * change.
 */
export function NotesFilter({
  tab,
  q,
  filters,
  underName,
  onChange,
}: {
  tab: NotesTab
  q: string
  filters: NotesFilters
  /** The record or space `under` names, for the picker's face. */
  underName: string | null
  onChange: (filters: NotesFilters) => void
}) {
  const [open, setOpen] = useState(false)
  const [facets, setFacets] = useState<NotesFacets | null>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    listNotesFacets({ data: { tab, q, filters } }).then(
      (next) => {
        if (live) setFacets(next)
      },
      () => {
        if (live) setFacets(null)
      },
    )
    return () => {
      live = false
    }
  }, [open, tab, q, filters])

  // A chip with no count of its own (`Mentions of me` left on by a reader
  // with no person record) reads 0: it shows nothing.
  const n = (count: number | null | undefined) =>
    facets === null ? null : (count ?? 0)
  const rows: ReadonlyArray<FilterFacetRow> = [
    {
      id: 'under',
      label: 'Filed under',
      picker: (
        <UnderPicker
          value={filters.under}
          name={underName}
          onChange={(under) => onChange({ ...filters, under })}
        />
      ),
      chips: [{ id: 'unfiled', label: 'Unfiled', count: n(facets?.unfiled) }],
    },
    {
      id: 'by',
      label: 'Written by',
      picker: (
        <MemberPicker
          label="Written by"
          value={filters.by}
          members={facets?.by ?? []}
          onChange={(by) => onChange({ ...filters, by })}
        />
      ),
      chips: [{ id: 'me', label: 'Me', count: n(facets?.mine) }],
    },
    {
      id: 'visible',
      label: 'Visible to',
      chips: NOTES_VISIBLE.map((v) => ({
        id: v,
        label: VISIBLE_LABELS[v],
        count: n(facets?.visible[v]),
      })),
    },
    {
      id: 'has',
      label: 'Has',
      // `Mentions of me` is offered only to a reader with a person record,
      // and stays while it is on so it can be pressed off.
      chips: NOTES_HAS.filter(
        (h) =>
          h !== 'mentions' ||
          filters.has.includes(h) ||
          (facets !== null && facets.has.mentions !== null),
      ).map((h) => ({
        id: h,
        label: HAS_LABELS[h],
        count: n(facets?.has[h]),
        ...(h === 'items' ? { mark: ITEMS_MARK } : {}),
      })),
    },
  ]

  return (
    <FilterControl
      facets={rows}
      on={{
        under: filters.unfiled ? ['unfiled'] : [],
        by: filters.mine ? ['me'] : [],
        visible: filters.visible,
        has: filters.has,
      }}
      onToggle={(facet, chip) => onChange(toggledFilter(filters, facet, chip))}
      onClear={() => onChange(NO_NOTES_FILTERS)}
      active={notesFiltersOn(filters)}
      count={
        facets === null ? null : { shown: facets.shown, total: facets.total }
      }
      open={open}
      onOpenChange={setOpen}
    />
  )
}

/** The filters with one chip pressed: on when it was off, off when on. */
function toggledFilter(
  f: NotesFilters,
  facet: string,
  chip: string,
): NotesFilters {
  switch (facet) {
    case 'under':
      return { ...f, unfiled: !f.unfiled }
    case 'by':
      return { ...f, mine: !f.mine }
    case 'visible': {
      const value = NOTES_VISIBLE.find((v) => v === chip)
      return value === undefined
        ? f
        : { ...f, visible: toggled(f.visible, value, NOTES_VISIBLE) }
    }
    case 'has': {
      const value = NOTES_HAS.find((v) => v === chip)
      return value === undefined
        ? f
        : { ...f, has: toggled(f.has, value, NOTES_HAS) }
    }
    default:
      return f
  }
}

/** The filters that are on, as the chips row under the tab bar draws them. */
export function notesAppliedFilters(
  f: NotesFilters,
  named: { readonly under: string | null; readonly by: string | null },
  onChange: (filters: NotesFilters) => void,
): Array<AppliedFilter> {
  const out: Array<AppliedFilter> = []
  if (f.under !== null)
    out.push({
      key: `under:${f.under}`,
      label: `Under ${named.under ?? 'a record'}`,
      onRemove: () => onChange({ ...f, under: null }),
    })
  if (f.unfiled)
    out.push({
      key: 'under:unfiled',
      label: 'Unfiled',
      onRemove: () => onChange({ ...f, unfiled: false }),
    })
  if (f.by !== null)
    out.push({
      key: `by:${f.by}`,
      label: `Written by ${named.by ?? 'a member'}`,
      onRemove: () => onChange({ ...f, by: null }),
    })
  if (f.mine)
    out.push({
      key: 'by:me',
      label: 'Written by me',
      onRemove: () => onChange({ ...f, mine: false }),
    })
  for (const v of f.visible)
    out.push({
      key: `visible:${v}`,
      label: VISIBLE_LABELS[v],
      onRemove: () =>
        onChange({ ...f, visible: f.visible.filter((x) => x !== v) }),
    })
  for (const v of f.has)
    out.push({
      key: `has:${v}`,
      label: HAS_LABELS[v],
      onRemove: () => onChange({ ...f, has: f.has.filter((x) => x !== v) }),
    })
  return out
}

/** The arrange menu with the Notes groupings and sorts. */
export function NotesArrange({
  group,
  sort,
  onGroup,
  onSort,
}: {
  group: NotesGroup
  sort: NotesSort
  onGroup: (group: NotesGroup) => void
  onSort: (sort: NotesSort) => void
}) {
  return (
    <ArrangeMenu
      label={arrangeLabel(group)}
      groups={NOTES_GROUPS.map((g) => ({ id: g, label: GROUP_LABELS[g] }))}
      group={group}
      onGroup={onGroup}
      sorts={NOTES_SORTS.map((s) => ({ id: s, label: SORT_LABELS[s] }))}
      sort={sort}
      onSort={onSort}
    />
  )
}

/**
 * The search on the folder's right edge, `/` to reach it. It holds no text
 * of its own: the page's `useSearchText` does, so however many times a
 * toolbar draws it, every field shows the one text.
 */
export function NotesSearch({
  text,
  onText,
  found,
}: {
  text: string
  onText: (text: string) => void
  /** What the search found, while the field holds what was read: `3 notes`. */
  found?: string | undefined
}) {
  return (
    <SearchField
      value={text}
      onValueChange={onText}
      label="Search titles and text"
      placeholder="Search titles and text"
      slash
      count={found}
      className="w-65"
    />
  )
}
