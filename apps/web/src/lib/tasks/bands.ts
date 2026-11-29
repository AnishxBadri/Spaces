import {
  dayKey,
  daysBetween,
  formatDay,
  formatWeekday,
  weekdayOf,
} from '@spaces/core/format'
import { monthBand, weekBand } from '#/lib/timeline/weeks'

/**
 * The Tasks page's pure half: which band a task falls in, what its end lane
 * reads, and how late it is. Days are compared as the reader's calendar
 * days (`today` is their clock's), a due day being a bare `YYYY-MM-DD`.
 * Weeks run Monday to Sunday, as every week band in the app does.
 */

/** The Tasks page's two folder tabs. */
export const TASKS_TABS = ['open', 'done'] as const
export type TasksTab = (typeof TASKS_TABS)[number]

/** How many closed tasks one page of Done reads. */
export const DONE_WINDOW = 50

/** One band of a list: a key unique in the list, its label, its rows. */
export type TaskBand<T> = {
  /** `overdue`, `today`, `week`, `next`, a month (`2026-12`) or `nodate`. */
  key: string
  /** As the band prints it, before the caps: `Overdue`, `December`. */
  label: string
  /** `Overdue` is the one band whose label is crimson. */
  late: boolean
  rows: Array<T>
}

/** Days from `today` to the Sunday that ends its week; 0 on a Sunday. */
function toSunday(today: string): number {
  return (7 - new Date(`${dayKey(today)}T00:00:00Z`).getUTCDay()) % 7
}

type OpenKey = 'overdue' | 'today' | 'week' | 'next' | 'nodate'

/** Which band an open task's due day falls in: a key, or the month it is in. */
export function dueBandKey(due: string | null, today: string): string {
  if (due === null) return 'nodate'
  const ahead = daysBetween(today, due)
  if (ahead < 0) return 'overdue'
  if (ahead === 0) return 'today'
  const sunday = toSunday(today)
  if (ahead <= sunday) return 'week'
  if (ahead <= sunday + 7) return 'next'
  return due.slice(0, 7)
}

const OPEN_LABEL: Record<OpenKey, string> = {
  overdue: 'Overdue',
  today: 'Today',
  week: 'This week',
  next: 'Next week',
  nodate: 'No date',
}

const isOpenKey = (key: string): key is OpenKey => key in OPEN_LABEL

/**
 * Open, ranked by urgency: `Overdue`, `Today`, `This week`, `Next week`, a
 * band per month, then `No date`. A band with nothing in it is absent. Rows
 * keep their order inside a band, so a read sorted soonest first stays so.
 */
export function openBands<T extends { dueDate: string | null }>(
  tasks: ReadonlyArray<T>,
  today: string,
): Array<TaskBand<T>> {
  const bands = new Map<string, TaskBand<T>>()
  for (const t of tasks) {
    const key = dueBandKey(t.dueDate, today)
    const band = bands.get(key)
    if (band !== undefined) band.rows.push(t)
    else
      bands.set(key, {
        key,
        label: isOpenKey(key) ? OPEN_LABEL[key] : monthBand(key, today),
        late: key === 'overdue',
        rows: [t],
      })
  }
  const rank = (key: string): string => {
    switch (key) {
      case 'overdue':
        return '0'
      case 'today':
        return '1'
      case 'week':
        return '2'
      case 'next':
        return '3'
      case 'nodate':
        return '9'
      default:
        return `4${key}`
    }
  }
  return [...bands.values()].sort((a, b) =>
    rank(a.key) < rank(b.key) ? -1 : rank(a.key) > rank(b.key) ? 1 : 0,
  )
}

/** A task that is overdue or due today is written large. */
export const isDueNow = (due: string | null, today: string): boolean =>
  due !== null && due <= today

/** `6d late` once a due day has passed; null on the day and before it. */
export function lateLabel(due: string | null, today: string): string | null {
  if (due === null) return null
  const late = daysBetween(due, today)
  return late > 0 ? `${String(late)}d late` : null
}

/**
 * A small row's day lane: the weekday with the day this week and next
 * (`Sat 28 Nov`), the day alone further out (`17 Dec`), blank with none.
 */
export function dueLane(due: string | null, today: string): string {
  if (due === null) return ''
  const key = dueBandKey(due, today)
  return key === 'week' || key === 'next' || key === 'today'
    ? formatWeekday(due, today)
    : formatDay(due, today)
}

/**
 * Done, as a log of when the work closed: `This week`, `Last week`, then a
 * band per month. The read is newest first, so a band is never split.
 */
export function doneBands<T extends { doneAt: string | null }>(
  tasks: ReadonlyArray<T>,
  today: string,
): Array<TaskBand<T>> {
  const out: Array<TaskBand<T>> = []
  for (const t of tasks) {
    const at = t.doneAt ?? ''
    const week = weekBand(at, today)
    const month = dayKey(at).slice(0, 7)
    // A close the reader's clock calls tomorrow is still this week's.
    const key =
      week === 'Upcoming' ? 'This week' : week === 'Earlier' ? month : week
    const label = key === month ? monthBand(month, today) : key
    const last = out.at(-1)
    if (last?.key === key) last.rows.push(t)
    else out.push({ key, label, late: false, rows: [t] })
  }
  return out
}

/** A Done row's lane: the weekday it closed this week (`Tue`), else the day. */
export function closedLane(doneAt: string | null, today: string): string {
  if (doneAt === null) return ''
  const week = weekBand(doneAt, today)
  return week === 'This week' || week === 'Upcoming'
    ? weekdayOf(doneAt)
    : formatDay(doneAt, today)
}
