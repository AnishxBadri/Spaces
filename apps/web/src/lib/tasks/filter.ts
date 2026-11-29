import { Schema } from 'effect'
import { TASKS_TABS } from './bands'
import type { TasksTab } from './bands'

/**
 * What the Tasks page can be narrowed and arranged by, as data: the facets'
 * values and labels, the groupings and sorts, and the arrange button's
 * words. Client-safe, so the page, the list read and its test share one
 * copy; the SQL that applies them sits beside the read.
 */

/** `Due`, Open's alone: days counted against the reader's own today. */
export const TASK_DUE = ['overdue', 'today', 'week', 'nodate'] as const
export type TaskDue = (typeof TASK_DUE)[number]

export const DUE_LABELS: Readonly<Record<TaskDue, string>> = {
  overdue: 'Overdue',
  today: 'Today',
  week: 'This week',
  nodate: 'No date',
}

/** How the list is banded. `due` is the urgency bands on Open, the close bands on Done. */
export const TASK_GROUPS = ['due', 'record', 'assignee', 'none'] as const
export type TaskGroup = (typeof TASK_GROUPS)[number]

/** How Open's rows are ordered. Done is always newest closed first. */
export const TASK_SORTS = ['soonest', 'latest', 'newest'] as const
export type TaskSort = (typeof TASK_SORTS)[number]

export const SORT_LABELS: Readonly<Record<TaskSort, string>> = {
  soonest: 'Soonest first',
  latest: 'Latest first',
  newest: 'Newly made first',
}

/** A grouping as the menu lists it; the due-day one is the tab's. */
export function groupLabel(group: TaskGroup, tab: TasksTab): string {
  switch (group) {
    case 'due':
      return tab === 'done' ? 'Day done' : 'Due day'
    case 'record':
      return 'Record'
    case 'assignee':
      return 'Assigned to'
    case 'none':
      return 'None'
  }
}

/** The arrange button's words: `By due day`, `By day done`, `By record`. */
export function arrangeLabel(group: TaskGroup, tab: TasksTab): string {
  if (group === 'none') return 'Not grouped'
  if (group === 'assignee') return 'By assignee'
  return `By ${groupLabel(group, tab).toLowerCase()}`
}

/**
 * The filters that are on. Facets are ANDed; the values inside one are ORed
 * (`About` a record or `No record`; any of the `Due` chips).
 * - `assignedTo` is one colleague's tasks, whatever `Mine · Everyone` says.
 * - `due` holds on Open only.
 */
export type TasksFilters = {
  /** The record or space the tasks are about. */
  readonly about: string | null
  /** The tasks about no record at all. */
  readonly noRecord: boolean
  readonly assignedTo: string | null
  readonly due: ReadonlyArray<TaskDue>
  /** The member who made the task. */
  readonly madeBy: string | null
  /** The tasks made from a write-up's action item; ORed with `madeBy`. */
  readonly fromWriteUp: boolean
}

export const NO_TASK_FILTERS: TasksFilters = {
  about: null,
  noRecord: false,
  assignedTo: null,
  due: [],
  madeBy: null,
  fromWriteUp: false,
}

/** The filters the open tab reads: `Due` is Open's alone. */
export function taskFiltersFor(f: TasksFilters, tab: TasksTab): TasksFilters {
  return tab === 'open' ? f : { ...f, due: [] }
}

/** How many filters are on in the open tab: the `Filter 2` count. */
export function taskFiltersOn(f: TasksFilters, tab: TasksTab): number {
  const on = taskFiltersFor(f, tab)
  return (
    (on.about === null ? 0 : 1) +
    (on.noRecord ? 1 : 0) +
    (on.assignedTo === null ? 0 : 1) +
    on.due.length +
    (on.madeBy === null ? 0 : 1) +
    (on.fromWriteUp ? 1 : 0)
  )
}

/** `values` with `value` added, or taken out when it is there, in `order`. */
export function toggledDue(
  values: ReadonlyArray<TaskDue>,
  value: TaskDue,
): Array<TaskDue> {
  const next = new Set(values)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return TASK_DUE.filter((v) => next.has(v))
}

/** The tokens of a comma list that are a `Due` chip, in the chips' order. */
export function dueTokens(list: string | undefined): Array<TaskDue> {
  const have = new Set((list ?? '').split(','))
  return TASK_DUE.filter((t) => have.has(t))
}

const uuid = Schema.String.check(Schema.isUUID())
const memberId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
)

/**
 * What the list read and the panel's counts take at the server-fn boundary,
 * besides Done's cursor and the focused task. `whose` is `Mine` unless
 * `everyone`; `today` is the reader's day.
 */
export const taskListFields = {
  tab: Schema.optional(Schema.Literals(TASKS_TABS)),
  whose: Schema.optional(Schema.Literals(['mine', 'everyone'])),
  about: Schema.optional(uuid),
  noRecord: Schema.optional(Schema.Boolean),
  assignedTo: Schema.optional(memberId),
  due: Schema.optional(
    Schema.Array(Schema.Literals(TASK_DUE)).check(Schema.isMaxLength(4)),
  ),
  madeBy: Schema.optional(memberId),
  fromWriteUp: Schema.optional(Schema.Boolean),
  q: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  sort: Schema.optional(Schema.Literals(TASK_SORTS)),
  today: Schema.optional(
    Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  ),
}

/** The fields a request carries, as `taskListFields` decodes them. */
export type TaskListInput = {
  readonly tab?: TasksTab | undefined
  readonly whose?: 'mine' | 'everyone' | undefined
  readonly about?: string | undefined
  readonly noRecord?: boolean | undefined
  readonly assignedTo?: string | undefined
  readonly due?: ReadonlyArray<TaskDue> | undefined
  readonly madeBy?: string | undefined
  readonly fromWriteUp?: boolean | undefined
  readonly q?: string | undefined
  readonly sort?: TaskSort | undefined
  readonly today?: string | undefined
}

/**
 * A request's fields as the read's params, for `reader`. `Mine` is the
 * reader as the assignee; `Assigned to` names one colleague, so it reads
 * under everyone's whatever `whose` says.
 */
export function taskReadOf(data: TaskListInput | undefined, reader: string) {
  const assignedTo = data?.assignedTo
  return {
    tab: data?.tab ?? 'open',
    assignee:
      assignedTo === undefined && data?.whose === 'mine' ? reader : undefined,
    about: data?.about,
    noRecord: data?.noRecord,
    assignedTo,
    due: data?.due,
    madeBy: data?.madeBy,
    fromWriteUp: data?.fromWriteUp,
    q: data?.q,
    sort: data?.sort,
    today: data?.today,
  }
}
