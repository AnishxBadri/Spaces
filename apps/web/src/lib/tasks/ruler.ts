import {
  daysBetween,
  formatDay,
  formatWeekday,
  weekdayOf,
} from '@spaces/core/format'
import { shiftDay } from '#/lib/meetings/day'

/**
 * The ruler of days over Open's bands, its pure half: which cell each task
 * falls in and what the cell draws. Tasks in, cells out, left to right:
 * `Overdue`, `Today`, one cell a day after today, `Later`, `No date`. Days
 * are the reader's calendar days, a due day a bare `YYYY-MM-DD`.
 */

/** How many days after today the ruler shows when the folder is wide enough. */
export const RULER_DAYS = 34

/** Squares a cell sets side by side before it folds to one and a count. */
const CAP = 3
/** `Overdue` is wider and holds more before it counts. */
const OVERDUE_CAP = 7

/** What a task's square says: late in crimson, due today in pine, ahead in ink. */
export type RulerTone = 'late' | 'today' | 'ahead'

export type RulerKind = 'overdue' | 'today' | 'day' | 'later' | 'nodate'

/**
 * One square. `ids` is the one task it stands for, or every task of a
 * folded cell; it is hollow when none of them is the reader's.
 */
export type RulerMark = { ids: ReadonlyArray<string>; hollow: boolean }

export type RulerCell = {
  /** `overdue`, `today`, the day (`2026-11-30`), `later` or `nodate`. */
  key: string
  kind: RulerKind
  /** The day's number, `DEC` on the first of a month, or the side cell's word. */
  label: string
  weekend: boolean
  monday: boolean
  /** The first of a month, which prints the month in place of its number. */
  monthStart: boolean
  tone: RulerTone
  /** Every task in the cell, in the list's order: a click goes to the first. */
  ids: ReadonlyArray<string>
  marks: ReadonlyArray<RulerMark>
  /** Set when the cell has folded its squares into one: how many it holds. */
  count: number | null
  /** The tooltip: the day and how many tasks fall on it. */
  tip: string
}

type RulerTask = {
  readonly id: string
  readonly dueDate: string | null
  readonly assigneeId: string
}

const tasksWord = (n: number) =>
  n === 0 ? 'No tasks' : `${String(n)} ${n === 1 ? 'task' : 'tasks'}`

/** `DEC`: the month a first-of-month cell prints, in caps. */
function monthCaps(day: string, today: string): string {
  // `formatDay` prints `1 Dec` (or `1 Jan 2027`): the month is its second word.
  return (formatDay(day, today).split(' ').at(1) ?? '').toUpperCase()
}

/** The squares a cell draws: the reader's own first, folded past `cap`. */
function marksOf(
  tasks: ReadonlyArray<RulerTask>,
  readerId: string,
  cap: number,
): { marks: Array<RulerMark>; count: number | null } {
  if (tasks.length > cap)
    return {
      marks: [
        {
          ids: tasks.map((t) => t.id),
          hollow: !tasks.some((t) => t.assigneeId === readerId),
        },
      ],
      count: tasks.length,
    }
  const own = tasks.filter((t) => t.assigneeId === readerId)
  const theirs = tasks.filter((t) => t.assigneeId !== readerId)
  return {
    marks: [
      ...own.map((t) => ({ ids: [t.id], hollow: false })),
      ...theirs.map((t) => ({ ids: [t.id], hollow: true })),
    ],
    count: null,
  }
}

/**
 * The ruler's cells for the open tasks the list shows, with `days` day
 * cells after today; a task due past the last of them falls in `Later`.
 * The marks follow the rows handed in, so a narrowed list draws fewer.
 */
export function rulerCells(
  tasks: ReadonlyArray<RulerTask>,
  today: string,
  readerId: string,
  days: number = RULER_DAYS,
): Array<RulerCell> {
  const span = Math.max(0, Math.min(days, RULER_DAYS))
  const overdue: Array<RulerTask> = []
  const due: Array<RulerTask> = []
  const later: Array<RulerTask> = []
  const nodate: Array<RulerTask> = []
  const byDay: Array<Array<RulerTask>> = Array.from({ length: span }, () => [])
  for (const t of tasks) {
    if (t.dueDate === null) {
      nodate.push(t)
      continue
    }
    const ahead = daysBetween(today, t.dueDate)
    if (ahead < 0) overdue.push(t)
    else if (ahead === 0) due.push(t)
    else if (ahead > span) later.push(t)
    else byDay[ahead - 1].push(t)
  }

  const cell = (
    key: string,
    kind: RulerKind,
    label: string,
    tone: RulerTone,
    tasksIn: ReadonlyArray<RulerTask>,
    name: string,
    day: { weekend: boolean; monday: boolean; monthStart: boolean } = {
      weekend: false,
      monday: false,
      monthStart: false,
    },
  ): RulerCell => ({
    key,
    kind,
    label,
    tone,
    ...day,
    ids: tasksIn.map((t) => t.id),
    ...marksOf(tasksIn, readerId, kind === 'overdue' ? OVERDUE_CAP : CAP),
    tip: `${name} · ${tasksWord(tasksIn.length)}`,
  })

  return [
    cell('overdue', 'overdue', 'Overdue', 'late', overdue, 'Overdue'),
    cell('today', 'today', 'Today', 'today', due, 'Today'),
    ...byDay.map((tasksOn, i) => {
      const day = shiftDay(today, i + 1)
      const weekday = weekdayOf(day)
      const monthStart = day.slice(8, 10) === '01'
      return cell(
        day,
        'day',
        monthStart ? monthCaps(day, today) : String(Number(day.slice(8, 10))),
        'ahead',
        tasksOn,
        formatWeekday(day, today),
        {
          weekend: weekday === 'Sat' || weekday === 'Sun',
          monday: weekday === 'Mon',
          monthStart,
        },
      )
    }),
    cell('later', 'later', 'Later', 'ahead', later, 'Later'),
    cell('nodate', 'nodate', 'No date', 'ahead', nodate, 'No date'),
  ]
}

/**
 * How many day cells fit a ruler `width` px wide: the side cells take their
 * fixed widths and every day 30px, up to {@link RULER_DAYS}.
 */
export function rulerDaysFor(width: number): number {
  // Overdue 84, Today 48, Later and No date 74 each.
  const sides = 84 + 48 + 74 + 74
  return Math.max(0, Math.min(RULER_DAYS, Math.floor((width - sides) / 30)))
}
