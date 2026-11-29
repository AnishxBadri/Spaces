import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { ArrangeMenu } from '#/components/list/arrange-menu'
import type { AppliedFilter } from '#/components/list/filter-chips'
import { FilterControl } from '#/components/list/filter-panel'
import type { FilterFacetRow } from '#/components/list/filter-panel'
import { PickPopover } from '#/components/record/details-add'
import { SearchField } from '#/components/ui/search-field'
import { Select } from '#/components/ui/select'
import type { Whose } from '#/lib/list/whose'
import {
  listLikelyTaskRecords,
  listTaskFacets,
  searchEntities,
} from '#/lib/server-fns'
import type { TaskFacets } from '#/lib/server-fns'
import type { TasksTab } from '#/lib/tasks/bands'
import {
  DUE_LABELS,
  NO_TASK_FILTERS,
  SORT_LABELS,
  TASK_DUE,
  TASK_GROUPS,
  TASK_SORTS,
  arrangeLabel,
  groupLabel,
  taskFiltersOn,
  toggledDue,
} from '#/lib/tasks/filter'
import type {
  TaskDue,
  TaskGroup,
  TaskSort,
  TasksFilters,
} from '#/lib/tasks/filter'
import { TASK_RECORD_KINDS } from '#/lib/tasks/kinds'

/**
 * The Tasks page's `Filter`, arrange menu, search and applied filters,
 * handed to the shared list parts as data. The only place that knows what a
 * Tasks filter is called.
 */

/** What the panel's counts are read under: the list's own read. */
export type TaskFacetsRead = {
  readonly tab: TasksTab
  readonly whose: Whose
  /** More than one member: only then is there an `Assigned to` to pick. */
  readonly team: boolean
  readonly q: string
  /** The filters the open tab reads. */
  readonly filters: TasksFilters
  /** The reader's day, that `Due` is counted against. */
  readonly today: string
}

/** The names the address's ids stand for, once the list has read them. */
export type TaskNames = {
  readonly about: string | null
  readonly assignedTo: string | null
  readonly madeBy: string | null
}

/** The crimson square `Overdue` leads with, as the late band's colour. */
const LATE_MARK = (
  <span aria-hidden className="size-1.5 shrink-0 bg-destructive" />
)

/** A filter's fields as the list read and the panel's counts take them. */
export function taskReadFields(read: Omit<TaskFacetsRead, 'team'>) {
  const f = read.filters
  return {
    tab: read.tab,
    whose: read.whose,
    today: read.today,
    ...(f.about === null ? {} : { about: f.about }),
    ...(f.noRecord ? { noRecord: true } : {}),
    ...(f.assignedTo === null ? {} : { assignedTo: f.assignedTo }),
    ...(f.due.length === 0 ? {} : { due: f.due }),
    ...(f.madeBy === null ? {} : { madeBy: f.madeBy }),
    ...(f.fromWriteUp ? { fromWriteUp: true } : {}),
    ...(read.q === '' ? {} : { q: read.q }),
  }
}

/**
 * The panel's counts, read while `open` and again while it stays open and
 * what they are read under changes; null while read.
 */
function useFacets(open: boolean, read: TaskFacetsRead): TaskFacets | null {
  const [facets, setFacets] = useState<TaskFacets | null>(null)
  const { tab, whose, q, filters, today } = read
  useEffect(() => {
    if (!open) return
    let live = true
    listTaskFacets({
      data: taskReadFields({ tab, whose, q, filters, today }),
    }).then(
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
  }, [open, tab, whose, q, filters, today])
  return facets
}

/**
 * `Filter n` and its panel: `About`, `Assigned to` (under `Everyone` only),
 * `Due` (Open only) and `Made by`.
 */
export function TasksFilter({
  read,
  named,
  onChange,
}: {
  read: TaskFacetsRead
  named: TaskNames
  onChange: (filters: TasksFilters) => void
}) {
  const [open, setOpen] = useState(false)
  const facets = useFacets(open, read)
  const { tab, filters } = read
  const n = (count: number | undefined) =>
    facets === null ? null : (count ?? 0)
  const rows: Array<FilterFacetRow> = [
    {
      id: 'about',
      label: 'About',
      picker: (
        <AboutPicker
          value={filters.about}
          name={named.about}
          onChange={(about) => onChange({ ...filters, about })}
        />
      ),
      chips: [{ id: 'none', label: 'No record', count: n(facets?.noRecord) }],
    },
    ...(read.team && read.whose === 'everyone'
      ? [
          {
            id: 'assignedTo',
            label: 'Assigned to',
            picker: (
              <MemberPicker
                label="Assigned to"
                value={filters.assignedTo}
                name={named.assignedTo}
                members={facets?.assignees ?? null}
                onChange={(assignedTo) => onChange({ ...filters, assignedTo })}
              />
            ),
            chips: [],
          },
        ]
      : []),
    ...(tab === 'open'
      ? [
          {
            id: 'due',
            label: 'Due',
            chips: TASK_DUE.map((d) => ({
              id: d,
              label: DUE_LABELS[d],
              count: n(facets?.due[d]),
              ...(d === 'overdue' ? { mark: LATE_MARK } : {}),
            })),
          },
        ]
      : []),
    {
      id: 'madeBy',
      label: 'Made by',
      picker: (
        <MemberPicker
          label="Made by"
          value={filters.madeBy}
          name={named.madeBy}
          members={facets?.makers ?? null}
          onChange={(madeBy) => onChange({ ...filters, madeBy })}
        />
      ),
      chips: [
        {
          id: 'writeup',
          label: 'From a write-up',
          count: n(facets?.fromWriteUp),
        },
      ],
    },
  ]
  return (
    <FilterControl
      facets={rows}
      on={{
        about: filters.noRecord ? ['none'] : [],
        due: tab === 'open' ? filters.due : [],
        madeBy: filters.fromWriteUp ? ['writeup'] : [],
      }}
      onToggle={(facet, chip) => onChange(toggledFilter(filters, facet, chip))}
      onClear={() => onChange(NO_TASK_FILTERS)}
      active={taskFiltersOn(filters, tab)}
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
  f: TasksFilters,
  facet: string,
  chip: string,
): TasksFilters {
  switch (facet) {
    case 'about':
      return { ...f, noRecord: !f.noRecord }
    case 'madeBy':
      return { ...f, fromWriteUp: !f.fromWriteUp }
    case 'due': {
      const value = TASK_DUE.find((v) => v === chip)
      return value === undefined ? f : { ...f, due: toggledDue(f.due, value) }
    }
    default:
      return f
  }
}

/** How an applied `Due` chip reads in the chips row. */
const DUE_APPLIED: Readonly<Record<TaskDue, string>> = {
  overdue: 'Overdue',
  today: 'Due today',
  week: 'Due this week',
  nodate: 'No date',
}

/** The filters that are on in the open tab, as the chips row draws them. */
export function tasksAppliedFilters(
  f: TasksFilters,
  tab: TasksTab,
  named: TaskNames,
  onChange: (filters: TasksFilters) => void,
): Array<AppliedFilter> {
  const out: Array<AppliedFilter> = []
  if (f.about !== null)
    out.push({
      key: 'about',
      label: `About ${named.about ?? '…'}`,
      onRemove: () => onChange({ ...f, about: null }),
    })
  if (f.noRecord)
    out.push({
      key: 'about:none',
      label: 'No record',
      onRemove: () => onChange({ ...f, noRecord: false }),
    })
  if (f.assignedTo !== null)
    out.push({
      key: `assigned:${f.assignedTo}`,
      label: `Assigned to ${named.assignedTo ?? 'a member'}`,
      onRemove: () => onChange({ ...f, assignedTo: null }),
    })
  if (tab === 'open')
    for (const d of f.due)
      out.push({
        key: `due:${d}`,
        label: DUE_APPLIED[d],
        onRemove: () => onChange({ ...f, due: f.due.filter((x) => x !== d) }),
      })
  if (f.madeBy !== null)
    out.push({
      key: `by:${f.madeBy}`,
      label: `Made by ${named.madeBy ?? 'a member'}`,
      onRemove: () => onChange({ ...f, madeBy: null }),
    })
  if (f.fromWriteUp)
    out.push({
      key: 'by:writeup',
      label: 'From a write-up',
      onRemove: () => onChange({ ...f, fromWriteUp: false }),
    })
  return out
}

/**
 * The arrange menu: `Group` on both tabs, `Sort` on Open alone, since Done
 * is a log read newest closed first a page at a time.
 */
export function TasksArrange({
  tab,
  group,
  sort,
  onGroup,
  onSort,
}: {
  tab: TasksTab
  group: TaskGroup
  sort: TaskSort
  onGroup: (group: TaskGroup) => void
  onSort: (sort: TaskSort) => void
}) {
  return (
    <ArrangeMenu
      label={arrangeLabel(group, tab)}
      groups={TASK_GROUPS.map((g) => ({ id: g, label: groupLabel(g, tab) }))}
      group={group}
      onGroup={onGroup}
      sorts={
        tab === 'open'
          ? TASK_SORTS.map((s) => ({ id: s, label: SORT_LABELS[s] }))
          : []
      }
      sort={sort}
      onSort={onSort}
    />
  )
}

/**
 * `Any record or space`: before a word is typed, the records tasks were
 * last made about; a word searches what a task can be about.
 */
function AboutPicker({
  value,
  name,
  onChange,
}: {
  value: string | null
  name: string | null
  onChange: (record: string | null) => void
}) {
  const [picked, setPicked] = useState<string | null>(null)
  const search = useCallback(async (q: string) => {
    const term = q.trim()
    if (term === '') return listLikelyTaskRecords()
    return searchEntities({ data: { q: term, kinds: [...TASK_RECORD_KINDS] } })
  }, [])
  const face =
    value === null ? 'Any record or space' : (name ?? picked ?? 'A record')
  return (
    <PickPopover
      align="start"
      eager
      placeholder="Search records and spaces…"
      search={search}
      lead={(hit) => <KindIcon of={{ kind: hit.kind }} />}
      onPick={(hit) => {
        setPicked(hit.name)
        onChange(hit.id)
        return Promise.resolve()
      }}
      foot={(close) =>
        value === null ? null : (
          <button
            type="button"
            onClick={() => {
              onChange(null)
              close()
            }}
            className="focus-ring-inset flex h-8 items-center px-3 text-left text-ui text-graphite hover:bg-bone hover:text-foreground"
          >
            Any record or space
          </button>
        )
      }
      trigger={
        <button
          type="button"
          data-filter-picker="about"
          className="focus-ring flex h-7 w-42 shrink-0 items-center justify-between gap-1.5 rounded-md border border-hairline bg-paper pr-1.5 pl-2.5 text-left text-label text-foreground transition-colors duration-100 ease-out-quart hover:bg-bone"
        >
          <span className="min-w-0 truncate">{face}</span>
          <ChevronDown aria-hidden className="size-4 shrink-0" />
        </button>
      }
    />
  )
}

/**
 * One member or `Anyone`, each member with the tasks they would leave.
 * Until the counts are read, a chosen member is the one row.
 */
function MemberPicker({
  label,
  value,
  name,
  members,
  onChange,
}: {
  label: string
  value: string | null
  name: string | null
  members: TaskFacets['assignees'] | null
  onChange: (member: string | null) => void
}) {
  return (
    <Select
      aria-label={label}
      value={value ?? ''}
      onChange={(m) => onChange(m === '' ? null : m)}
      items={[
        { value: '', label: 'Anyone' },
        ...(members === null
          ? value === null
            ? []
            : [{ value, label: name ?? 'A member' }]
          : members.map((m) => ({
              value: m.id,
              label: m.name,
              render: (
                <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                  <span className="min-w-0 truncate">{m.name}</span>
                  <span className="tabular shrink-0 mono text-micro text-graphite">
                    {m.count.toLocaleString('en-US')}
                  </span>
                </span>
              ),
            }))),
      ]}
      width="content"
      placeholder="Anyone"
      className="h-7 w-42 border-hairline text-label"
    />
  )
}

/** How long the search waits after the last key before it reads again. */
const SEARCH_QUIET_MS = 250

/**
 * `Search tasks`: the page's one search field and its one typed text,
 * handed to the address once typing pauses.
 */
export function TasksSearch({
  q,
  onSearch,
}: {
  /** The search the list was read with. */
  q: string
  /** Once typing pauses, with the trimmed text. */
  onSearch: (q: string) => void
}) {
  const [text, setText] = useState(q)
  const latest = useRef(onSearch)
  latest.current = onSearch
  // A search from outside (Back, a link) replaces the text only while the
  // text still holds the search it replaces; typing ahead of a read wins.
  const before = useRef(q)
  useEffect(() => {
    const was = before.current
    before.current = q
    setText((typed) => (typed.trim() === was ? q : typed))
  }, [q])
  useEffect(() => {
    if (text.trim() === q) return
    const timer = setTimeout(() => latest.current(text.trim()), SEARCH_QUIET_MS)
    return () => clearTimeout(timer)
  }, [text, q])
  return (
    <SearchField
      value={text}
      onValueChange={setText}
      label="Search tasks"
      placeholder="Search tasks"
      slash
      className="w-65"
    />
  )
}
