import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import {
  McpToolQueryFailed,
  McpToolRefused,
  resolveEntityRefProgram,
} from '@spaces/core/writes/read/record'
import { listTasksProgram, readableWriteUpsProgram } from '#/lib/tasks/list'
import { taskReadOf } from '#/lib/tasks/filter'
import type { TaskDue } from '#/lib/tasks/filter'
import { TASK_RECORD_KINDS } from '#/lib/tasks/kinds'
import {
  meetingListProgram,
  meetingRecordsProgram,
} from '#/lib/interactions/meeting-read'
import { NO_MEETING_FILTERS } from '#/lib/meetings/filter'
import { appOrigin, recordUrl } from './record-url'
import { pageMore, pageWindow } from './paging'
import type { PageInput, PageMore } from './paging'

/**
 * `list_tasks` and `list_meetings`: the Tasks and Meetings pages' own reads,
 * run as the token's owner, so `mine` is the pages' `Mine` and a write-up is
 * named only where canRead lets the owner read it. Days are UTC days, the
 * server's, since a token carries no time zone.
 */

/**
 * At most this many tasks or meetings per answer, and the default page;
 * `total` counts them all.
 */
export const AGENDA_MAX = 50

type Reader = { id: string }

/** A record a task is about or a meeting is linked to, with its page. */
export type AgendaRecord = { id: string; name: string; url: string | null }

type DayRange = { from: string; to: string }

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpToolQueryFailed({ cause }),
  })

/** Today, as the server's UTC day. */
export const utcToday = () => new Date().toISOString().slice(0, 10)

/** The UTC day `n` days after `day`. */
export const shiftUtcDay = (day: string, n: number): string => {
  const at = new Date(`${day}T00:00:00Z`)
  at.setUTCDate(at.getUTCDate() + n)
  return at.toISOString().slice(0, 10)
}

const refuseBackwards = (range: DayRange) =>
  range.from > range.to
    ? Effect.fail(
        new McpToolRefused({
          message: `The range runs backwards: ${range.from} is after ${range.to}`,
        }),
      )
    : Effect.void

const recordOf = (
  r: { id: string; name: string; kind: string; objectSlug: string | null },
  origin: string,
): AgendaRecord => ({
  id: r.id,
  name: r.name,
  url: recordUrl({ kind: r.kind, id: r.id, objectSlug: r.objectSlug }, origin),
})

// ---------------------------------------------------------------------------
// list_tasks

export type ListTasksInput = PageInput & {
  readonly whose?: 'mine' | 'everyone' | undefined
  readonly status?: 'open' | 'done' | undefined
  readonly due?: 'overdue' | 'today' | 'this_week' | DayRange | undefined
  readonly about?: string | undefined
}

export type AgendaTask = {
  id: string
  text: string
  due: string | null
  assignee: string
  done: boolean
  doneAt: string | null
  about: Array<AgendaRecord>
}

export type ListTasksAnswer = PageMore & {
  /** The day `overdue`, `today` and `this_week` are counted from. */
  today: string
  total: number
  tasks: Array<AgendaTask>
}

/**
 * The page's `Due` chips a named window reads. `this_week` is today through
 * Sunday: the page's `Today` and `This week` chips together, since a person
 * asking about their week counts today in it.
 */
const DUE_CHIPS: Readonly<
  Record<'overdue' | 'today' | 'this_week', ReadonlyArray<TaskDue>>
> = {
  overdue: ['overdue'],
  today: ['today'],
  this_week: ['today', 'week'],
}

/**
 * The Tasks page's read, `listTasksProgram`, with the tool's words: Open
 * soonest due first, Done most recently closed first, each with the id
 * last, a page of at most `AGENDA_MAX` from `offset`. `due` is Open's alone,
 * as on the page, so asking it of Done refuses.
 */
export const listTasksToolProgram = Effect.fn('listTasksToolProgram')(
  function* (
    reader: Reader,
    input: ListTasksInput,
  ): Effect.fn.Return<ListTasksAnswer, McpToolRefused | McpToolQueryFailed> {
    const status = input.status ?? 'open'
    const due = input.due
    if (due !== undefined && status === 'done')
      return yield* new McpToolRefused({
        message: 'due narrows open tasks only; leave it out to list done tasks',
      })
    const range = typeof due === 'object' ? due : undefined
    if (range !== undefined) yield* refuseBackwards(range)
    const about =
      input.about === undefined
        ? undefined
        : yield* resolveEntityRefProgram(reader, input.about, {
            kinds: TASK_RECORD_KINDS,
          })
    const today = utcToday()
    const page = pageWindow(input, AGENDA_MAX)
    const read = yield* listTasksProgram({
      ...taskReadOf(
        {
          tab: status,
          whose: input.whose ?? 'mine',
          about,
          due: typeof due === 'string' ? DUE_CHIPS[due] : undefined,
          sort: 'soonest',
          today,
        },
        reader.id,
      ),
      dueBetween: range,
      skip: page.offset,
    }).pipe(Effect.mapError((cause) => new McpToolQueryFailed({ cause })))
    // Open reads whole and is cut here; Done's window already starts at the
    // offset. `shown` counts the tab either way.
    const rows =
      status === 'open'
        ? read.rows.slice(page.offset, page.offset + page.limit)
        : read.rows.slice(0, page.limit)
    const origin = appOrigin()
    return {
      today,
      total: read.shown,
      ...pageMore(page.offset, rows.length, read.shown),
      tasks: rows.map((t) => ({
        id: t.id,
        text: t.content,
        due: t.dueDate,
        assignee: t.assigneeName,
        done: t.doneAt !== null,
        doneAt: t.doneAt,
        about: t.entities.map((e) => recordOf(e, origin)),
      })),
    }
  },
)

// ---------------------------------------------------------------------------
// list_meetings

export type ListMeetingsInput = PageInput & {
  readonly from?: string | undefined
  readonly to?: string | undefined
  readonly whose?: 'mine' | 'everyone' | undefined
  readonly with?: string | undefined
}

export type AgendaMeeting = {
  id: string
  title: string | null
  startsAt: string
  endsAt: string
  /** Everyone in it by name, or by address where no record names them. */
  people: Array<string>
  records: Array<AgendaRecord>
  /** Null when there is none, or when the owner may not read it. */
  writeUp: { id: string; title: string; url: string | null } | null
  cancelled: boolean
  url: string | null
}

export type ListMeetingsAnswer = PageMore & {
  from: string
  to: string
  total: number
  meetings: Array<AgendaMeeting>
}

/**
 * The Meetings page's read, `meetingListProgram`, over the meetings that
 * start on a day from `from` through `to`, in time order.
 * - Upcoming is everything not yet ended at its `now`; read with `now` at
 *   the start of `from`, its agenda (`rows`, before `until`) is the range,
 *   once the few that began the day before are dropped. Its rows are read
 *   whole in start order with the id last, so their count is the total and
 *   a page is a slice of them.
 * - The write-up comes from `readableWriteUpsProgram`, canRead as the owner:
 *   someone else's private one is not named.
 */
export const listMeetingsToolProgram = Effect.fn('listMeetingsToolProgram')(
  function* (
    reader: Reader,
    input: ListMeetingsInput,
  ): Effect.fn.Return<ListMeetingsAnswer, McpToolRefused | McpToolQueryFailed> {
    const from = input.from ?? utcToday()
    const to = input.to ?? shiftUtcDay(from, 6)
    yield* refuseBackwards({ from, to })
    const owner = (yield* query(() =>
      db
        .select({ id: user.id, name: user.name, email: user.email })
        .from(user)
        .where(eq(user.id, reader.id)),
    )).at(0)
    if (owner === undefined)
      return yield* new McpToolQueryFailed({
        cause: new Error('the token’s owner is gone'),
      })
    const withId =
      input.with === undefined
        ? null
        : yield* resolveEntityRefProgram(reader, input.with)
    const start = new Date(`${from}T00:00:00Z`)
    const page = yield* meetingListProgram(
      { id: owner.id, email: owner.email },
      {
        tab: 'upcoming',
        whose: input.whose ?? 'mine',
        now: start.toISOString(),
        until: `${shiftUtcDay(to, 1)}T00:00:00.000Z`,
        filters: { ...NO_MEETING_FILTERS, with: withId },
      },
    ).pipe(Effect.mapError((cause) => new McpToolQueryFailed({ cause })))
    const inRange = page.rows.filter(
      (m) => Date.parse(m.startsAt) >= start.getTime(),
    )
    const cut = pageWindow(input, AGENDA_MAX)
    const shown = inRange.slice(cut.offset, cut.offset + cut.limit)
    const [records, writeUps] = yield* Effect.all([
      meetingRecordsProgram(shown.map((m) => m.id)),
      readableWriteUpsProgram(
        shown.flatMap((m) => (m.noteId === null ? [] : [m.noteId])),
        owner.id,
      ),
    ]).pipe(Effect.mapError((cause) => new McpToolQueryFailed({ cause })))
    const origin = appOrigin()
    return {
      from,
      to,
      total: inRange.length,
      ...pageMore(cut.offset, shown.length, inRange.length),
      meetings: shown.map((m) => {
        const writeUp = m.noteId === null ? undefined : writeUps.get(m.noteId)
        return {
          id: m.id,
          title: m.title,
          startsAt: m.startsAt,
          endsAt: m.endsAt,
          // The row leaves out the reader and names teammates apart.
          people: [...(m.mine ? [owner.name] : []), ...m.members, ...m.people],
          records: (records.get(m.id) ?? []).map((r) => recordOf(r, origin)),
          writeUp:
            writeUp === undefined
              ? null
              : {
                  ...writeUp,
                  url: recordUrl({ kind: 'note', id: writeUp.id }, origin),
                },
          cancelled: m.cancelled,
          url: recordUrl({ kind: 'meeting', id: m.id }, origin),
        }
      }),
    }
  },
)
