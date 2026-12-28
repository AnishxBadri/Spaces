import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { and, count, eq, inArray, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  enrichmentRecord,
  entity,
  entityAlias,
  integration,
  interaction,
  interactionDocument,
  interactionEntity,
  interactionNote,
  note,
  suggestion,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { task } from '@spaces/db/schema/tasks'
import { ref } from '@spaces/core/context/ref'
import type {
  MeetingInput,
  MeetingLaneContext,
} from '@spaces/core/writes/interactions/meeting-lane'
import { truncateAndReseed } from '#/test/reseed'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { insertTaskInTx } from '#/lib/tasks/create'
import { removeMeetingProgram } from '#/lib/interactions/meeting-remove'
import { writeIntegrationInteraction } from '@spaces/core/writes/interactions/write'
import {
  recorderKey,
  removeRecordedNotesProgram,
  writeRecordedNote,
} from '@spaces/core/writes/interactions/recorded-note'
import type {
  RecordedNoteInput,
  RecordedNoteOwner,
} from '@spaces/core/writes/interactions/recorded-note'
import { logMeetingProgram, resolveAttendeesProgram } from './meeting'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * The calendar's arrival lane against a real database: one event is one
 * `meeting` row keyed by its uid, born once — unless the noise rules refuse
 * it — and then followed in place; attendees become records through the
 * participants module the mailbox uses.
 */

type Meeting = Extract<MeetingInput, { _tag: 'meeting' }>

const anIntegration = async (): Promise<MeetingLaneContext> => {
  const row = (
    await db
      .insert(integration)
      .values({
        capabilityId: 'google-calendar',
        version: '0.1.0',
        enabled: true,
      })
      .returning({ id: integration.id })
  ).at(0)
  if (!row) throw new Error('no integration row')
  return { integrationId: row.id, authorId: FIXTURE_ACTOR.id }
}

const aMember = async (email: string) => {
  await db.insert(user).values({
    id: `member-${randomUUID().slice(0, 8)}`,
    name: email,
    email,
    emailVerified: true,
  })
}

const meeting = (overrides: Partial<Meeting> = {}): Meeting => ({
  _tag: 'meeting',
  uid: 'acme-catchup@google.com',
  eventId: 'acme-catchup',
  status: 'scheduled',
  startsAt: new Date('2026-10-12T10:00:00.000Z'),
  endsAt: new Date('2026-10-12T11:00:00.000Z'),
  subject: 'Acme catch-up',
  organizer: 'anish@fund.example',
  conferenceUrl: 'https://meet.google.com/abc-defg-hij',
  location: null,
  recurringInstanceId: null,
  attendees: [
    { email: 'anish@fund.example', name: null, rsvp: 'accepted', self: true },
    {
      email: 'jane@acme-robotics.example',
      name: 'Jane Founder',
      rsvp: 'accepted',
      self: false,
    },
  ],
  ...overrides,
})

const log = (ctx: MeetingLaneContext, input: MeetingInput) =>
  Effect.runPromise(logMeetingProgram(ctx, input))

const meetings = async () =>
  (
    await db
      .select({ n: count() })
      .from(interaction)
      .where(eq(interaction.kind, 'meeting'))
  ).at(0)?.n ?? 0

const rowOf = async (uid: string) => {
  const row = (
    await db.select().from(interaction).where(eq(interaction.messageId, uid))
  ).at(0)
  if (!row) throw new Error(`no row ${uid}`)
  return row
}

const edgesOf = async (interactionId: string) =>
  (
    await db
      .select({ id: interactionEntity.entityId })
      .from(interactionEntity)
      .where(eq(interactionEntity.interactionId, interactionId))
  )
    .map((r) => r.id)
    .sort()

const holderOf = async (kind: 'email' | 'domain', valueNorm: string) => {
  const row = (
    await db
      .select({ id: entityAlias.entityId })
      .from(entityAlias)
      .where(
        and(eq(entityAlias.kind, kind), eq(entityAlias.valueNorm, valueNorm)),
      )
  ).at(0)
  if (!row) throw new Error(`nobody holds ${kind} ${valueNorm}`)
  return row.id
}

beforeEach(async () => {
  // Per-test isolation: every test counts the meetings it wrote.
  await truncateAndReseed()
  await aMember('anish@fund.example')
})

describe('the meeting lane', () => {
  it('births an external meeting on its uid, with its attendees as records', async () => {
    const ctx = await anIntegration()
    const out = await log(ctx, meeting())
    expect(out.outcome).toBe('created')
    const row = await rowOf('acme-catchup@google.com')
    expect(row).toMatchObject({
      kind: 'meeting',
      sourceClass: 'integration',
      sourceRef: ctx.integrationId,
      subject: 'Acme catch-up',
      noteId: null,
    })
    expect(row.occurredAt.toISOString()).toBe('2026-10-12T10:00:00.000Z')
    expect(row.meta).toEqual({
      kind: 'meeting',
      ends_at: '2026-10-12T11:00:00.000Z',
      status: 'scheduled',
      conference_url: 'https://meet.google.com/abc-defg-hij',
      organizer: 'anish@fund.example',
      recurring_instance_id: null,
      rsvp: {
        'anish@fund.example': 'accepted',
        'jane@acme-robotics.example': 'accepted',
      },
      calendar_event_id: 'acme-catchup',
    })
    const jane = await holderOf('email', 'jane@acme-robotics.example')
    const acme = await holderOf('domain', 'acme-robotics.example')
    expect(await edgesOf(row.id)).toEqual([acme, jane].sort())
  })

  it('writes nothing for an internal standup, a declined pitch or a cancelled event it never saw', async () => {
    const ctx = await anIntegration()
    await aMember('partner@fund.example')
    const standup = await log(
      ctx,
      meeting({
        uid: 'standup@google.com',
        attendees: [
          {
            email: 'anish@fund.example',
            name: null,
            rsvp: 'accepted',
            self: true,
          },
          {
            email: 'partner@fund.example',
            name: null,
            rsvp: 'accepted',
            self: false,
          },
        ],
      }),
    )
    const declined = await log(
      ctx,
      meeting({
        uid: 'declined@google.com',
        attendees: [
          {
            email: 'anish@fund.example',
            name: null,
            rsvp: 'declined',
            self: true,
          },
          {
            email: 'kim@delta.example',
            name: null,
            rsvp: 'accepted',
            self: false,
          },
        ],
      }),
    )
    const cancelled = await log(
      ctx,
      meeting({ uid: 'gone@google.com', status: 'cancelled' }),
    )
    expect([standup, declined, cancelled]).toEqual([
      { outcome: 'refused', reason: 'no attendee from outside' },
      { outcome: 'refused', reason: 'declined by the calendar owner' },
      { outcome: 'refused', reason: 'cancelled before it was synced' },
    ])
    expect(await meetings()).toBe(0)
  })

  it('follows a changed event in place: time, attendees and RSVPs on the same row', async () => {
    const ctx = await anIntegration()
    const born = await log(ctx, meeting())
    if (born.outcome !== 'created') throw new Error('not born')
    const jane = await holderOf('email', 'jane@acme-robotics.example')

    const moved = await log(
      ctx,
      meeting({
        startsAt: new Date('2026-10-13T15:00:00.000Z'),
        endsAt: new Date('2026-10-13T15:30:00.000Z'),
        attendees: [
          {
            email: 'anish@fund.example',
            name: null,
            rsvp: 'accepted',
            self: true,
          },
          {
            email: 'raj@acme-robotics.example',
            name: 'Raj',
            rsvp: 'tentative',
            self: false,
          },
        ],
      }),
    )
    expect(moved).toEqual({
      outcome: 'updated',
      interactionId: born.interactionId,
    })
    expect(await meetings()).toBe(1)
    const row = await rowOf('acme-catchup@google.com')
    expect(row.occurredAt.toISOString()).toBe('2026-10-13T15:00:00.000Z')
    expect(row.meta).toMatchObject({
      ends_at: '2026-10-13T15:30:00.000Z',
      rsvp: {
        'anish@fund.example': 'accepted',
        'raj@acme-robotics.example': 'tentative',
      },
    })
    const raj = await holderOf('email', 'raj@acme-robotics.example')
    const acme = await holderOf('domain', 'acme-robotics.example')
    // Jane left the invite: her edge goes; the company stays through Raj.
    expect(await edgesOf(row.id)).toEqual([acme, raj].sort())
    expect(await edgesOf(row.id)).not.toContain(jane)
  })

  it('marks a cancelled meeting and never deletes or resurrects it', async () => {
    const ctx = await anIntegration()
    await log(ctx, meeting())
    const cancelled = await log(ctx, meeting({ status: 'cancelled' }))
    expect(cancelled.outcome).toBe('updated')
    const again = await log(ctx, meeting({ status: 'cancelled' }))
    expect(again.outcome).toBe('updated')
    expect(await meetings()).toBe(1)
    expect((await rowOf('acme-catchup@google.com')).meta).toMatchObject({
      status: 'cancelled',
    })
  })

  it('finds a meeting by its event id when the cancellation names nothing else', async () => {
    const ctx = await anIntegration()
    const born = await log(ctx, meeting())
    if (born.outcome !== 'created') throw new Error('not born')
    expect(
      await log(ctx, {
        _tag: 'meeting-cancelled',
        eventId: 'acme-catchup',
        uid: null,
      }),
    ).toEqual({ outcome: 'updated', interactionId: born.interactionId })
    expect((await rowOf('acme-catchup@google.com')).meta).toMatchObject({
      status: 'cancelled',
      ends_at: '2026-10-12T11:00:00.000Z',
    })
    expect(
      await log(ctx, {
        _tag: 'meeting-cancelled',
        eventId: 'never',
        uid: null,
      }),
    ).toEqual({ outcome: 'refused', reason: 'no meeting holds this event' })
    expect(await meetings()).toBe(1)
  })

  it('is one row when two calendars hold the same event — the second write conflicts', async () => {
    const anish = await anIntegration()
    const partner = await anIntegration()
    const [a, b] = await Promise.all([
      log(anish, meeting()),
      log(partner, meeting({ eventId: 'partner-copy' })),
    ])
    expect([a.outcome, b.outcome].sort()).toEqual(['created', 'updated'])
    expect(await meetings()).toBe(1)
    const row = await rowOf('acme-catchup@google.com')
    expect(a).toMatchObject({ interactionId: row.id })
    expect(b).toMatchObject({ interactionId: row.id })
  })
})

describe('Remove from Spaces', () => {
  /** Anish, an attendee member: the `Mine` rule's reader. */
  const anish = async () => {
    const row = (
      await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, 'anish@fund.example'))
    ).at(0)
    if (!row) throw new Error('no member')
    return { id: row.id, email: 'anish@fund.example', role: 'member' }
  }

  const remove = async (id: string, scope: 'meeting' | 'series') =>
    Effect.runPromise(removeMeetingProgram(await anish(), id, scope))

  const born = async (ctx: MeetingLaneContext, m: Meeting) => {
    const out = await log(ctx, m)
    if (out.outcome !== 'created') throw new Error(`not born: ${m.uid}`)
    return out.interactionId
  }

  /** One occurrence of the Monday standup with Acme, keyed as the plugin keys it. */
  const occurrence = (day: string): Meeting =>
    meeting({
      uid: `acme-weekly@google.com#${day}T10:00:00.000Z`,
      eventId: `acme-weekly_${day.replaceAll('-', '')}`,
      startsAt: new Date(`${day}T10:00:00.000Z`),
      endsAt: new Date(`${day}T10:30:00.000Z`),
      recurringInstanceId: `acme-weekly_${day.replaceAll('-', '')}`,
    })

  it('keeps a removed meeting out: the next sync does not bring it back', async () => {
    const ctx = await anIntegration()
    const id = await born(ctx, meeting())
    expect(await remove(id, 'meeting')).toEqual({ removed: 1 })
    expect(await meetings()).toBe(0)
    expect(await log(ctx, meeting())).toEqual({
      outcome: 'refused',
      reason: 'removed from Spaces',
    })
    expect(await meetings()).toBe(0)
    // The people it created stay.
    await holderOf('email', 'jane@acme-robotics.example')
  })

  it('removes a whole series, and no occurrence held or to come is born again', async () => {
    const ctx = await anIntegration()
    const first = await born(ctx, occurrence('2026-10-12'))
    await born(ctx, occurrence('2026-10-19'))
    const other = await born(ctx, meeting())
    expect(await remove(first, 'series')).toEqual({ removed: 2 })
    expect(await meetings()).toBe(1)
    for (const day of ['2026-10-12', '2026-10-19', '2026-10-26'])
      expect(await log(ctx, occurrence(day))).toMatchObject({
        outcome: 'refused',
      })
    expect(await meetings()).toBe(1)
    expect((await rowOf('acme-catchup@google.com')).id).toBe(other)
  })

  it('removes one occurrence alone when asked for this meeting', async () => {
    const ctx = await anIntegration()
    const first = await born(ctx, occurrence('2026-10-12'))
    await remove(first, 'meeting')
    expect(await log(ctx, occurrence('2026-10-12'))).toMatchObject({
      outcome: 'refused',
    })
    expect(await log(ctx, occurrence('2026-10-19'))).toMatchObject({
      outcome: 'created',
    })
  })

  it('leaves a past meeting’s write-up as a note and its task as a task', async () => {
    const ctx = await anIntegration()
    const id = await born(ctx, meeting())
    const writeUp = (
      await db
        .insert(entity)
        .values({ kind: 'note', canonicalName: 'Acme catch-up' })
        .returning({ id: entity.id })
    ).at(0)
    if (!writeUp) throw new Error('no note')
    await db.insert(note).values({
      entityId: writeUp.id,
      authorId: FIXTURE_ACTOR.id,
      title: 'Acme catch-up',
      bodyMd: 'Send the data room by Friday.',
    })
    await db
      .update(interaction)
      .set({ noteId: writeUp.id })
      .where(eq(interaction.id, id))
    const acme = await holderOf('domain', 'acme-robotics.example')
    // An action item from the write-up, accepted: the task and its proposal.
    const made = await db.transaction((tx) =>
      insertTaskInTx(tx, {
        content: 'Send the data room',
        dueDate: null,
        assigneeId: FIXTURE_ACTOR.id,
        createdBy: FIXTURE_ACTOR.id,
        entityIds: [acme],
      }),
    )
    await db.insert(suggestion).values({
      entityId: acme,
      kind: 'task',
      payload: { title: 'Send the data room', due: null, entity_id: acme },
      refs: [ref.note(writeUp.id), ref.interaction(id)],
      proposedByType: 'system',
      status: 'accepted',
      decidedBy: FIXTURE_ACTOR.id,
      decidedAt: new Date(),
    })

    await remove(id, 'meeting')
    expect(await meetings()).toBe(0)
    const kept = await db
      .select({ title: note.title })
      .from(note)
      .where(eq(note.entityId, writeUp.id))
    expect(kept).toEqual([{ title: 'Acme catch-up' }])
    const stillTask = await db
      .select({ content: task.content })
      .from(task)
      .where(eq(task.id, made.id))
    expect(stillTask).toEqual([{ content: 'Send the data room' }])
    expect(await log(ctx, meeting())).toMatchObject({ outcome: 'refused' })
  })
})

describe('a recorder note that arrives before its calendar event', () => {
  const UID = 'acme-catchup@google.com'
  const START = new Date('2026-10-12T10:00:00.000Z')

  /** A recorder installed beside the calendars, as Granola is. */
  const aRecorder = async (): Promise<RecordedNoteOwner> => {
    const row = (
      await db
        .insert(integration)
        .values({
          capabilityId: 'granola',
          version: '0.1.0',
          enabled: true,
          manifest: { name: 'Granola' },
        })
        .returning({ id: integration.id })
    ).at(0)
    if (!row) throw new Error('no recorder row')
    return {
      integrationId: row.id,
      connectionId: null,
      authorId: FIXTURE_ACTOR.id,
    }
  }

  const aNote = (
    overrides: Partial<RecordedNoteInput> = {},
  ): RecordedNoteInput => ({
    providerNoteId: 'not_acme',
    title: 'Acme catch-up',
    startedAt: START,
    durationSeconds: 3000,
    emails: ['anish@fund.example', 'jane@acme-robotics.example'],
    calendarEventId: null,
    icalUid: null,
    summary: '## Acme\n- Raising a seed',
    typedNotes: null,
    transcript: null,
    webUrl: 'https://notes.granola.ai/d/not_acme',
    recordingUrl: 'https://notes.granola.ai/r/not_acme',
    raw: { id: 'not_acme' },
    ...overrides,
  })

  /** The note written the way `Content.logRecordedNote` writes it. */
  const record = async (owner: RecordedNoteOwner, input = aNote()) => {
    const edges = await Effect.runPromise(
      resolveAttendeesProgram(
        { integrationId: owner.integrationId, authorId: owner.authorId },
        input.emails.map((email) => ({ email, name: null })),
      ),
    )
    return writeRecordedNote(owner, input, edges)
  }

  const keyOf = (owner: RecordedNoteOwner, providerNoteId = 'not_acme') =>
    recorderKey(owner.integrationId, owner.connectionId, providerNoteId)

  /** Every meeting or call row, oldest first. */
  const conversations = () =>
    db
      .select()
      .from(interaction)
      .where(inArray(interaction.kind, ['meeting', 'call']))
      .orderBy(interaction.createdAt)

  const receipts = async () =>
    (await db.select({ n: count() }).from(enrichmentRecord)).at(0)?.n ?? 0

  it('is one meeting row: the calendar event adopts the call the note was born as', async () => {
    const recorder = await aRecorder()
    const calendar = await anIntegration()
    const noted = await record(recorder)
    expect(noted.outcome).toBe('born')
    const writeUp = (await rowOf(keyOf(recorder))).noteId
    expect(writeUp).not.toBeNull()

    const out = await log(calendar, meeting())
    const rows = await conversations()
    expect(rows).toHaveLength(1)
    const row = await rowOf(UID)
    expect(out).toEqual({ outcome: 'created', interactionId: row.id })
    expect(row.id).toBe(noted.interactionId)
    expect(row).toMatchObject({
      kind: 'meeting',
      sourceRef: calendar.integrationId,
      subject: 'Acme catch-up',
      noteId: writeUp,
    })
    expect(row.meta).toMatchObject({
      kind: 'meeting',
      status: 'scheduled',
      calendar_event_id: 'acme-catchup',
      recorder_events: [
        {
          provider_event_id: keyOf(recorder),
          web_url: 'https://notes.granola.ai/d/not_acme',
        },
      ],
    })
    const jane = await holderOf('email', 'jane@acme-robotics.example')
    const acme = await holderOf('domain', 'acme-robotics.example')
    expect(await edgesOf(row.id)).toEqual([acme, jane].sort())
  })

  /** What an entity is known by, since ids differ between runs. */
  const aliasesOf = async (entityId: string) =>
    (
      await db
        .select({ kind: entityAlias.kind, value: entityAlias.valueNorm })
        .from(entityAlias)
        .where(eq(entityAlias.entityId, entityId))
    )
      .map((a) => `${a.kind}:${a.value}`)
      .sort()
      .join(',')

  /**
   * The end state, free of run-specific ids: every meeting or call row with
   * its key, status, edges, recorder events, notes and artifacts.
   */
  const normalForm = async (recorder: RecordedNoteOwner) => {
    const rows = await conversations()
    return Promise.all(
      rows.map(async (row) => {
        const meta = row.meta
        const notes = await db
          .select({ role: interactionNote.role, n: count() })
          .from(interactionNote)
          .where(eq(interactionNote.interactionId, row.id))
          .groupBy(interactionNote.role)
          .orderBy(interactionNote.role)
        const documents = await db
          .select({ role: interactionDocument.role, n: count() })
          .from(interactionDocument)
          .where(eq(interactionDocument.interactionId, row.id))
          .groupBy(interactionDocument.role)
          .orderBy(interactionDocument.role)
        return {
          kind: row.kind,
          messageId: row.messageId?.replace(recorder.integrationId, 'REC'),
          status: meta?.kind === 'meeting' ? meta.status : null,
          edges: (
            await Promise.all((await edgesOf(row.id)).map(aliasesOf))
          ).sort(),
          recorderEvents:
            meta?.kind === 'meeting'
              ? (meta.recorder_events ?? []).map((e) => ({
                  key: e.provider_event_id.replace(
                    recorder.integrationId,
                    'REC',
                  ),
                  webUrl: e.web_url ?? null,
                }))
              : [],
          writeUp: row.noteId !== null,
          notes,
          documents,
        }
      }),
    )
  }

  type Op = 'calendar A' | 'calendar B' | 'note'

  const permutations = <T>(xs: ReadonlyArray<T>): Array<Array<T>> =>
    xs.length === 0
      ? [[]]
      : xs.flatMap((x, i) =>
          permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [
            x,
            ...rest,
          ]),
        )

  /** One run from an empty workspace: the operations in order, then the end state. */
  const run = async (ops: ReadonlyArray<Op>) => {
    await truncateAndReseed()
    await aMember('anish@fund.example')
    const a = await anIntegration()
    const b = await anIntegration()
    const recorder = await aRecorder()
    for (const op of ops) {
      if (op === 'calendar A') await log(a, meeting())
      else if (op === 'calendar B')
        await log(b, meeting({ eventId: 'partner-copy' }))
      else await record(recorder)
    }
    return normalForm(recorder)
  }

  const ALL: ReadonlyArray<Op> = ['calendar A', 'calendar B', 'note']

  it('ends in the same state whatever order the calendars and the note arrive in', async () => {
    const orders = permutations(ALL)
    expect(orders).toHaveLength(6)
    const first = await run(orders[0] ?? [])
    expect(first).toHaveLength(1)
    expect(first.at(0)).toMatchObject({
      kind: 'meeting',
      messageId: UID,
      status: 'scheduled',
      recorderEvents: [{ key: 'rec:REC:workspace:not_acme' }],
      writeUp: true,
      documents: [{ role: 'recording_link', n: 1 }],
    })
    for (const order of orders.slice(1))
      expect({ order, state: await run(order) }).toEqual({
        order,
        state: first,
      })
  })

  it('changes nothing when every arrival is delivered twice', async () => {
    for (const order of permutations(ALL)) {
      const once = await run(order)
      const twice = await run(order.flatMap((op) => [op, op]))
      expect({ order, state: twice }).toEqual({ order, state: once })
      expect({ order, rows: once.length }).toEqual({ order, rows: 1 })
    }
  })

  it('answers duplicate on the adopted row when the note is delivered again', async () => {
    const recorder = await aRecorder()
    const calendar = await anIntegration()
    await record(recorder)
    const born = await log(calendar, meeting())
    if (born.outcome !== 'created') throw new Error('not adopted')
    const before = await receipts()
    const again = await record(recorder)
    expect(again).toMatchObject({
      outcome: 'duplicate',
      interactionId: born.interactionId,
    })
    expect(await receipts()).toBe(before)
    expect(await conversations()).toHaveLength(1)
  })

  it('takes the note off the adopted meeting and leaves the meeting when the note is removed', async () => {
    const recorder = await aRecorder()
    const calendar = await anIntegration()
    await record(recorder)
    const born = await log(calendar, meeting())
    if (born.outcome !== 'created') throw new Error('not adopted')
    expect(
      await Effect.runPromise(
        removeRecordedNotesProgram(recorder, [keyOf(recorder)]),
      ),
    ).toEqual([born.interactionId])
    const adoptedThenRemoved = await normalForm(recorder)
    expect(adoptedThenRemoved).toMatchObject([
      {
        kind: 'meeting',
        messageId: UID,
        recorderEvents: [],
        writeUp: false,
        notes: [],
      },
    ])
    expect(await receipts()).toBe(0)

    // The same as a note that attached to a meeting already there, then left.
    await truncateAndReseed()
    await aMember('anish@fund.example')
    const recorder2 = await aRecorder()
    await log(await anIntegration(), meeting())
    await record(recorder2)
    await Effect.runPromise(
      removeRecordedNotesProgram(recorder2, [keyOf(recorder2)]),
    )
    expect(await normalForm(recorder2)).toEqual(adoptedThenRemoved)
  })

  describe('a call that is not this meeting stays a call', () => {
    /** The calendar event logged after `before`: its own meeting, the call untouched. */
    const untouched = async (before: () => Promise<string>) => {
      const callId = await before()
      const call = (
        await db.select().from(interaction).where(eq(interaction.id, callId))
      ).at(0)
      const callEdges = await edgesOf(callId)
      const out = await log(await anIntegration(), meeting())
      const row = await rowOf(UID)
      expect(out).toEqual({ outcome: 'created', interactionId: row.id })
      expect(row.id).not.toBe(callId)
      expect(row.kind).toBe('meeting')
      expect(row.meta).not.toHaveProperty('recorder_events')
      expect(
        (
          await db.select().from(interaction).where(eq(interaction.id, callId))
        ).at(0),
      ).toEqual(call)
      expect(await edgesOf(callId)).toEqual(callEdges)
      expect(await conversations()).toHaveLength(2)
    }

    it('a note naming someone who is not on the invite', async () => {
      await untouched(async () => {
        const out = await record(
          await aRecorder(),
          aNote({
            emails: [
              'anish@fund.example',
              'jane@acme-robotics.example',
              'bob@elsewhere.example',
            ],
          }),
        )
        expect(out.outcome).toBe('born')
        return out.interactionId
      })
    })

    it('a note taken two hours from the event', async () => {
      await untouched(async () => {
        const out = await record(
          await aRecorder(),
          aNote({ startedAt: new Date(START.getTime() + 2 * 60 * 60 * 1000) }),
        )
        expect(out.outcome).toBe('born')
        return out.interactionId
      })
    })

    it('a note taken forty minutes from the event, just outside the window', async () => {
      await untouched(async () => {
        const out = await record(
          await aRecorder(),
          aNote({ startedAt: new Date(START.getTime() + 40 * 60 * 1000) }),
        )
        expect(out.outcome).toBe('born')
        return out.interactionId
      })
    })

    it('a note naming nobody outside the workspace, so no person is on the call', async () => {
      await untouched(async () => {
        const out = await record(
          await aRecorder(),
          aNote({ emails: ['anish@fund.example'] }),
        )
        expect(out.outcome).toBe('born')
        expect(await edgesOf(out.interactionId)).toEqual([])
        return out.interactionId
      })
    })

    it('a call logged by hand at the same time with the same person', async () => {
      await untouched(async () => {
        const people = await Effect.runPromise(
          resolveAttendeesProgram(await anIntegration(), [
            { email: 'jane@acme-robotics.example', name: null },
          ]),
        )
        const row = (
          await db
            .insert(interaction)
            .values({ kind: 'call', subject: 'Call Jane', occurredAt: START })
            .returning({ id: interaction.id })
        ).at(0)
        if (!row) throw new Error('no call')
        await db
          .insert(interactionEntity)
          .values(
            people.map((entityId) => ({ interactionId: row.id, entityId })),
          )
        return row.id
      })
    })

    it('a call an integration logged with no recorder receipt', async () => {
      await untouched(async () => {
        const dialer = await anIntegration()
        const people = await Effect.runPromise(
          resolveAttendeesProgram(dialer, [
            { email: 'jane@acme-robotics.example', name: null },
          ]),
        )
        const written = await db.transaction((tx) =>
          writeIntegrationInteraction(tx, {
            integrationId: dialer.integrationId,
            kind: 'call',
            messageId: 'dialer-call-1',
            threadId: null,
            subject: 'Call Jane',
            occurredAt: START,
            meta: {
              kind: 'call',
              provider_event_id: 'dialer-call-1',
              duration_seconds: 600,
            },
            body: null,
            edges: people,
          }),
        )
        if (written.kind !== 'written') throw new Error('no call')
        return written.interactionId
      })
    })
  })

  it('adopts only the nearest of two members’ calls and leaves the other', async () => {
    const first = await aRecorder()
    const second = await aRecorder()
    const near = await record(
      first,
      aNote({ startedAt: new Date(START.getTime() + 2 * 60 * 1000) }),
    )
    const far = await record(
      second,
      aNote({ startedAt: new Date(START.getTime() + 10 * 60 * 1000) }),
    )
    const out = await log(await anIntegration(), meeting())
    expect(out).toEqual({
      outcome: 'created',
      interactionId: near.interactionId,
    })
    const left = (
      await db
        .select({ kind: interaction.kind })
        .from(interaction)
        .where(eq(interaction.id, far.interactionId))
    ).at(0)
    expect(left).toEqual({ kind: 'call' })
  })

  it.each([
    {
      refusal: 'cancelled',
      event: meeting({ status: 'cancelled' }),
      reason: 'cancelled before it was synced',
    },
    {
      refusal: 'declined by the calendar owner',
      event: meeting({
        attendees: [
          {
            email: 'anish@fund.example',
            name: null,
            rsvp: 'declined',
            self: true,
          },
          {
            email: 'jane@acme-robotics.example',
            name: 'Jane Founder',
            rsvp: 'accepted',
            self: false,
          },
        ],
      }),
      reason: 'declined by the calendar owner',
    },
  ])('adopts nothing for an event refused as $refusal', async (c) => {
    const recorder = await aRecorder()
    const out = await record(recorder)
    const before = await normalForm(recorder)
    const call = async () =>
      (
        await db
          .select()
          .from(interaction)
          .where(eq(interaction.id, out.interactionId))
      ).at(0)
    const held = await call()
    expect(await log(await anIntegration(), c.event)).toEqual({
      outcome: 'refused',
      reason: c.reason,
    })
    expect(await call()).toEqual(held)
    expect(held).toMatchObject({
      kind: 'call',
      messageId: expect.stringMatching(/^rec:/),
    })
    expect(await normalForm(recorder)).toEqual(before)
  })
})

describe('a bare cancellation', () => {
  const cancel: MeetingInput = {
    _tag: 'meeting-cancelled',
    eventId: 'acme-catchup',
    uid: null,
  }

  const marked = {
    nothing_to_note: true as const,
    recorder_events: [
      {
        provider_event_id: 'rec-quillwort-1',
        receipt_id: randomUUID(),
        web_url: 'https://notes.example/d/quillwort',
      },
    ],
  }

  /** The meeting's meta with another writer's marks added. */
  const markIn = async (
    tx: Pick<typeof db, 'select' | 'update'>,
    id: string,
  ) => {
    const held = (
      await tx
        .select({ meta: interaction.meta })
        .from(interaction)
        .where(eq(interaction.id, id))
        .for('update')
    ).at(0)
    if (held?.meta?.kind !== 'meeting') throw new Error('no meeting meta')
    await tx
      .update(interaction)
      .set({ meta: { ...held.meta, ...marked } })
      .where(eq(interaction.id, id))
  }

  it('sets only the status, keeping every other writer’s marks, and is the same the second time', async () => {
    const ctx = await anIntegration()
    const born = await log(ctx, meeting())
    if (born.outcome !== 'created') throw new Error('not born')
    await db.transaction((tx) => markIn(tx, born.interactionId))

    expect(await log(ctx, cancel)).toEqual({
      outcome: 'updated',
      interactionId: born.interactionId,
    })
    const once = await rowOf('acme-catchup@google.com')
    expect(once.meta).toMatchObject({ status: 'cancelled', ...marked })

    await log(ctx, cancel)
    const twice = await rowOf('acme-catchup@google.com')
    expect(twice.meta).toEqual(once.meta)
  })

  it('does not undo a write that commits while it waits for the row', async () => {
    const ctx = await anIntegration()
    const born = await log(ctx, meeting())
    if (born.outcome !== 'created') throw new Error('not born')

    // Hold the row locked with the marks written but not committed, start
    // the cancellation, and commit only once Postgres shows it waiting on a
    // lock: whatever it read before blocking is what it writes back.
    let cancelled: Promise<unknown> = Promise.resolve()
    await db.transaction(async (tx) => {
      await markIn(tx, born.interactionId)
      cancelled = log(ctx, cancel)
      const giveUp = Date.now() + 10_000
      for (;;) {
        if (Date.now() > giveUp)
          throw new Error('the cancellation never waited')
        const waiting = await db.execute<{ n: number }>(sql`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `)
        if ((waiting.rows.at(0)?.n ?? 0) > 0) break
      }
    })
    await cancelled

    expect((await rowOf('acme-catchup@google.com')).meta).toMatchObject({
      status: 'cancelled',
      ...marked,
    })
  })
})
