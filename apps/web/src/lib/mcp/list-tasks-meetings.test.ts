import { Cause, Effect, Exit, Option, Schema } from 'effect'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  company,
  entity,
  interaction,
  interactionEntity,
  note,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import type { MeetingMeta } from '@spaces/db/schema/interactions'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { toolRegistry } from './registry'
import type { ToolCaller } from './registry'
import { listMeetingsToolProgram, listTasksToolProgram } from './tools-agenda'

/**
 * `list_tasks` and `list_meetings` over the Tasks and Meetings pages' reads,
 * as the token's owner: the owner's own by default, a teammate's under
 * `everyone`, narrowed by record, and a private write-up of someone else's
 * never named. Days are counted from the real UTC today.
 */

const me = { id: FIXTURE_ACTOR.id }
const caller: ToolCaller = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'token', tokenId: 'list-tasks-meetings' },
}

const dayAfter = (n: number) => {
  const at = new Date()
  at.setUTCDate(at.getUTCDate() + n)
  return at.toISOString().slice(0, 10)
}
const today = dayAfter(0)
/** Noon UTC, `n` days from today. */
const noonAfter = (n: number) => `${dayAfter(n)}T12:00:00.000Z`

async function aCompany(name: string): Promise<string> {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('company not written')
  await db.insert(company).values({ entityId: ent.id })
  return ent.id
}

async function aMember(name: string): Promise<{ id: string; email: string }> {
  const email = `${crypto.randomUUID()}@fund.example`
  const row = (
    await db
      .insert(user)
      .values({
        id: crypto.randomUUID(),
        name,
        email,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('member not written')
  return { id: row.id, email }
}

async function ownerEmail(): Promise<string> {
  const row = (
    await db
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, FIXTURE_ACTOR.id))
  ).at(0)
  if (!row) throw new Error('no fixture actor')
  return row.email
}

async function aTask(input: {
  content: string
  assigneeId?: string
  due?: string
  doneAt?: Date
  about?: Array<string>
}): Promise<string> {
  const row = (
    await db
      .insert(task)
      .values({
        content: input.content,
        assigneeId: input.assigneeId ?? FIXTURE_ACTOR.id,
        createdBy: FIXTURE_ACTOR.id,
        ...(input.due === undefined ? {} : { dueDate: input.due }),
        ...(input.doneAt === undefined ? {} : { doneAt: input.doneAt }),
      })
      .returning({ id: task.id })
  ).at(0)
  if (!row) throw new Error('task not written')
  for (const entityId of input.about ?? [])
    await db.insert(taskEntity).values({ taskId: row.id, entityId })
  return row.id
}

const meetingMeta = (
  at: string,
  organizer: string,
  over: Partial<MeetingMeta> = {},
): MeetingMeta => ({
  kind: 'meeting',
  ends_at: new Date(Date.parse(at) + 30 * 60_000).toISOString(),
  status: 'scheduled',
  conference_url: null,
  organizer,
  recurring_instance_id: null,
  rsvp: { [organizer]: 'accepted', 'ana@flent.io': 'accepted' },
  ...over,
})

async function aMeeting(input: {
  subject: string
  at: string
  organizer: string
  records?: Array<string>
  noteId?: string
}): Promise<string> {
  const row = (
    await db
      .insert(interaction)
      .values({
        kind: 'meeting',
        subject: input.subject,
        occurredAt: new Date(input.at),
        meta: meetingMeta(input.at, input.organizer),
        ...(input.noteId === undefined ? {} : { noteId: input.noteId }),
      })
      .returning({ id: interaction.id })
  ).at(0)
  if (!row) throw new Error('meeting not written')
  for (const entityId of input.records ?? [])
    await db
      .insert(interactionEntity)
      .values({ interactionId: row.id, entityId })
  return row.id
}

async function aNote(input: {
  title: string
  authorId: string
  visibility: 'shared' | 'private'
}): Promise<string> {
  const n = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: input.title })
      .returning({ id: entity.id })
  ).at(0)
  if (!n) throw new Error('note not written')
  await db.insert(note).values({
    entityId: n.id,
    authorId: input.authorId,
    title: input.title,
    visibility: input.visibility,
  })
  return n.id
}

/** The ids among `rows` this test made, in the answer's order: isolation is per file. */
const ours = (
  rows: ReadonlyArray<{ id: string }>,
  made: ReadonlyArray<string>,
) => rows.map((r) => r.id).filter((id) => made.includes(id))

/** The sentence a refused call answers with. */
const refusal = async (exit: Promise<Exit.Exit<unknown, Error>>) => {
  const done = await exit
  if (Exit.isSuccess(done)) throw new Error('expected a refusal')
  const failure = Cause.findErrorOption(done.cause)
  return Option.isSome(failure) ? failure.value.message : null
}

describe('list_tasks', () => {
  it('answers the owner’s open tasks, soonest due first, with the total', async () => {
    const kavya = await aMember('Kavya')
    const later = await aTask({ content: 'Later', due: dayAfter(5) })
    const sooner = await aTask({ content: 'Sooner', due: dayAfter(1) })
    const undated = await aTask({ content: 'Whenever' })
    await aTask({ content: 'Kavya’s', assigneeId: kavya.id, due: today })
    await aTask({
      content: 'Closed',
      due: dayAfter(-1),
      doneAt: new Date(),
    })

    const out = await Effect.runPromise(listTasksToolProgram(me, {}))
    expect(out.tasks.map((t) => t.id)).toEqual([sooner, later, undated])
    expect(out.total).toBe(3)
    expect(out.today).toBe(today)
    expect(out.tasks.at(0)).toMatchObject({
      text: 'Sooner',
      due: dayAfter(1),
      done: false,
      doneAt: null,
      about: [],
    })

    const everyone = await Effect.runPromise(
      listTasksToolProgram(me, { whose: 'everyone' }),
    )
    expect(everyone.total).toBe(4)
    expect(everyone.tasks.at(0)?.assignee).toBe('Kavya')
  })

  it('narrows to overdue, to a week, to a range, and lists done ones newest first', async () => {
    const late = await aTask({ content: 'Late', due: dayAfter(-2) })
    const now = await aTask({ content: 'Now', due: today })
    const far = await aTask({ content: 'Far', due: dayAfter(30) })
    const first = await aTask({
      content: 'Done first',
      doneAt: new Date(Date.now() - 60_000),
    })
    const second = await aTask({ content: 'Done second', doneAt: new Date() })
    const made = [late, now, far, first, second]

    const overdue = await Effect.runPromise(
      listTasksToolProgram(me, { due: 'overdue' }),
    )
    expect(overdue.tasks.map((t) => t.id)).toEqual([late])
    expect(overdue.total).toBe(1)

    const week = await Effect.runPromise(
      listTasksToolProgram(me, { due: 'this_week' }),
    )
    expect(ours(week.tasks, made)).toEqual([now])

    const range = await Effect.runPromise(
      listTasksToolProgram(me, {
        due: { from: dayAfter(-2), to: dayAfter(30) },
      }),
    )
    expect(ours(range.tasks, made)).toEqual([late, now, far])

    const done = await Effect.runPromise(
      listTasksToolProgram(me, { status: 'done' }),
    )
    expect(ours(done.tasks, made)).toEqual([second, first])
    expect(done.tasks.every((t) => t.done && t.doneAt !== null)).toBe(true)

    expect(
      await refusal(
        Effect.runPromiseExit(
          listTasksToolProgram(me, { status: 'done', due: 'overdue' }),
        ),
      ),
    ).toMatch(/open tasks only/)
  })

  it('narrows to the tasks about a company, by name, and touches it', async () => {
    const acme = await aCompany('Acme Rockets')
    const other = await aCompany('Other Co')
    const about = await aTask({ content: 'Call Acme', about: [acme] })
    await aTask({ content: 'Call Other', about: [other] })

    const out = await Effect.runPromise(
      toolRegistry.call('list_tasks', caller, { about: 'acme rockets' }),
    )
    expect(out.touches).toEqual([acme])
    expect(out.found).toBe(1)
    expect(out.value).toMatchObject({
      total: 1,
      tasks: [
        {
          id: about,
          about: [
            {
              id: acme,
              name: 'Acme Rockets',
              url: expect.stringMatching(new RegExp(`/companies/${acme}$`)),
            },
          ],
        },
      ],
    })

    expect(
      await refusal(
        Effect.runPromiseExit(
          toolRegistry.call('list_tasks', caller, { about: 'Nobody Inc' }),
        ),
      ),
    ).toMatch(/Nobody Inc/)
  })

  it('refuses a day that is not a day in a sentence', async () => {
    expect(
      await refusal(
        Effect.runPromiseExit(
          toolRegistry.call('list_tasks', caller, {
            due: { from: '2026-02-30', to: '2026-03-01' },
          }),
        ),
      ),
    ).toContain('"2026-02-30" is not a day; give one as YYYY-MM-DD')
  })
})

describe('list_meetings', () => {
  it('answers the owner’s meetings for the next seven days, in time order', async () => {
    const mine = await ownerEmail()
    const kavya = await aMember('Kavya')
    const flent = await aCompany('Flent')
    const second = await aMeeting({
      subject: 'Second',
      at: noonAfter(6),
      organizer: mine,
      records: [flent],
    })
    const first = await aMeeting({
      subject: 'First',
      at: noonAfter(0),
      organizer: mine,
    })
    await aMeeting({ subject: 'Too late', at: noonAfter(7), organizer: mine })
    await aMeeting({ subject: 'Too early', at: noonAfter(-1), organizer: mine })
    const theirs = await aMeeting({
      subject: 'Kavya’s',
      at: noonAfter(2),
      organizer: kavya.email,
    })

    const out = await Effect.runPromise(listMeetingsToolProgram(me, {}))
    expect(out.from).toBe(today)
    expect(out.to).toBe(dayAfter(6))
    expect(out.meetings.map((m) => m.id)).toEqual([first, second])
    expect(out.total).toBe(2)
    expect(out.meetings.at(1)).toMatchObject({
      title: 'Second',
      cancelled: false,
      writeUp: null,
      records: [{ id: flent, name: 'Flent' }],
      url: expect.stringMatching(
        new RegExp(`/meetings\\?modal=meeting&id=${second}$`),
      ),
    })
    expect(out.meetings.at(1)?.people).toContain('ana@flent.io')

    const everyone = await Effect.runPromise(
      listMeetingsToolProgram(me, { whose: 'everyone' }),
    )
    expect(everyone.meetings.map((m) => m.id)).toEqual([first, theirs, second])
    expect(everyone.meetings.at(1)?.people).toContain('Kavya')

    const withFlent = await Effect.runPromise(
      toolRegistry.call('list_meetings', caller, { with: 'Flent' }),
    )
    expect(withFlent.found).toBe(1)
    expect(withFlent.touches).toEqual([flent])
  })

  it('names a write-up only when the owner may read it', async () => {
    const mine = await ownerEmail()
    const other = await aMember('Other Partner')
    const shared = await aNote({
      title: 'Shared notes',
      authorId: other.id,
      visibility: 'shared',
    })
    const hidden = await aNote({
      title: 'Their private notes',
      authorId: other.id,
      visibility: 'private',
    })
    const open = await aMeeting({
      subject: 'Open',
      at: noonAfter(1),
      organizer: mine,
      noteId: shared,
    })
    const closed = await aMeeting({
      subject: 'Closed',
      at: noonAfter(2),
      organizer: mine,
      noteId: hidden,
    })

    const out = await Effect.runPromise(
      toolRegistry.call('list_meetings', caller, {}),
    )
    expect(out.touches).toContain(shared)
    expect(out.touches).not.toContain(hidden)
    expect(out.value).toMatchObject({
      meetings: expect.arrayContaining([
        expect.objectContaining({
          id: open,
          writeUp: {
            id: shared,
            title: 'Shared notes',
            url: expect.stringMatching(new RegExp(`/notes/${shared}$`)),
          },
        }),
        expect.objectContaining({ id: closed, writeUp: null }),
      ]),
    })
    expect(JSON.stringify(out.value)).not.toContain(hidden)
    expect(JSON.stringify(out.value)).not.toContain('Their private notes')
  })

  it('refuses a range that runs backwards, and a day that is not a day', async () => {
    expect(
      await refusal(
        Effect.runPromiseExit(
          listMeetingsToolProgram(me, { from: dayAfter(3), to: today }),
        ),
      ),
    ).toMatch(/runs backwards/)
    expect(
      await refusal(
        Effect.runPromiseExit(
          toolRegistry.call('list_meetings', caller, { from: 'next Friday' }),
        ),
      ),
    ).toContain('"next Friday" is not a day')
  })
})

const rowIds = Schema.Array(Schema.Struct({ id: Schema.String }))

/**
 * Every id a tool answers, following `next_offset` from the first page: the
 * first page's answer beside them.
 */
async function pageThrough(
  tool: 'list_tasks' | 'list_meetings',
  input: Record<string, unknown>,
  key: 'tasks' | 'meetings',
) {
  const answer = Schema.decodeUnknownSync(
    Schema.Struct({
      total: Schema.Number,
      has_more: Schema.Boolean,
      next_offset: Schema.optional(Schema.Number),
      tasks: Schema.optional(rowIds),
      meetings: Schema.optional(rowIds),
    }),
  )
  const read = async (offset: number) => {
    const out = await Effect.runPromise(
      toolRegistry.call(tool, caller, { ...input, offset }),
    )
    const page = answer(out.value)
    return {
      ids: (page[key] ?? []).map((r) => r.id),
      total: page.total,
      hasMore: page.has_more,
      next: page.next_offset,
    }
  }
  const first = await read(0)
  const seen = [...first.ids]
  let at = first.next
  while (typeof at === 'number') {
    const page = await read(at)
    expect(page.total).toBe(first.total)
    seen.push(...page.ids)
    at = page.hasMore ? page.next : undefined
  }
  return { first, seen }
}

describe('paging', () => {
  it('list_tasks pages 60 open and 60 done tasks by offset, each once', async () => {
    const paged = await aCompany('Paged Tasks Co')
    // One statement each, so due days, creation and closing tie and the id
    // alone keeps the pages apart.
    const open = await db
      .insert(task)
      .values(
        Array.from({ length: 60 }, (_, i) => ({
          content: `Open ${String(i)}`,
          assigneeId: FIXTURE_ACTOR.id,
          createdBy: FIXTURE_ACTOR.id,
          ...(i % 3 === 0 ? {} : { dueDate: dayAfter(i % 2) }),
        })),
      )
      .returning({ id: task.id })
    const closedAt = new Date()
    const done = await db
      .insert(task)
      .values(
        Array.from({ length: 60 }, (_, i) => ({
          content: `Done ${String(i)}`,
          assigneeId: FIXTURE_ACTOR.id,
          createdBy: FIXTURE_ACTOR.id,
          doneAt: closedAt,
        })),
      )
      .returning({ id: task.id })
    await db
      .insert(taskEntity)
      .values(
        [...open, ...done].map((t) => ({ taskId: t.id, entityId: paged })),
      )

    const openPages = await pageThrough('list_tasks', { about: paged }, 'tasks')
    expect(openPages.first).toMatchObject({
      total: 60,
      hasMore: true,
      next: 50,
    })
    expect(openPages.first.ids).toHaveLength(50)
    expect(openPages.seen).toHaveLength(60)
    expect(new Set(openPages.seen)).toEqual(new Set(open.map((t) => t.id)))

    const donePages = await pageThrough(
      'list_tasks',
      { about: paged, status: 'done', limit: 25 },
      'tasks',
    )
    expect(donePages.first).toMatchObject({
      total: 60,
      hasMore: true,
      next: 25,
    })
    expect(donePages.seen).toHaveLength(60)
    expect(new Set(donePages.seen)).toEqual(new Set(done.map((t) => t.id)))

    const past = await Effect.runPromise(
      listTasksToolProgram(me, { about: paged, status: 'done', offset: 600 }),
    )
    expect(past).toMatchObject({ total: 60, has_more: false, tasks: [] })
    expect(past).not.toHaveProperty('next_offset')
  })

  it('list_meetings pages 60 meetings by offset, each once', async () => {
    const mine = await ownerEmail()
    const paged = await aCompany('Paged Meetings Co')
    // Pairs start together, so the start time ties and the id breaks it.
    const made = await db
      .insert(interaction)
      .values(
        Array.from({ length: 60 }, (_, i) => {
          const at = `${dayAfter(i % 7)}T${String(8 + Math.floor(i / 14)).padStart(2, '0')}:00:00.000Z`
          return {
            kind: 'meeting' as const,
            subject: `Paged ${String(i)}`,
            occurredAt: new Date(at),
            meta: meetingMeta(at, mine),
          }
        }),
      )
      .returning({ id: interaction.id })
    await db
      .insert(interactionEntity)
      .values(made.map((m) => ({ interactionId: m.id, entityId: paged })))

    const pages = await pageThrough(
      'list_meetings',
      { with: paged },
      'meetings',
    )
    expect(pages.first).toMatchObject({ total: 60, hasMore: true, next: 50 })
    expect(pages.seen).toHaveLength(60)
    expect(new Set(pages.seen)).toEqual(new Set(made.map((m) => m.id)))

    const past = await Effect.runPromise(
      listMeetingsToolProgram(me, { with: paged, offset: 60 }),
    )
    expect(past).toMatchObject({ total: 60, has_more: false, meetings: [] })
  })
})
