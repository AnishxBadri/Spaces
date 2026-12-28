import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  company,
  entity,
  entityAlias,
  interaction,
  interactionEntity,
  link,
  note,
  person,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import type {
  InteractionKind,
  MeetingMeta,
} from '@spaces/db/schema/interactions'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { RECENT_ROWS, meetingSheetProgram } from './meeting-sheet-read'

/**
 * The sheet's `FIRST MEETING` and `NEW` are decided by what was stored
 * before the meeting's start: an earlier meeting with the company, an
 * earlier interaction with the person. What comes after never counts.
 */

const reader = { id: FIXTURE_ACTOR.id }

async function aCompany(name: string): Promise<string> {
  const [ent] = await db
    .insert(entity)
    .values({ kind: 'company', canonicalName: name })
    .returning({ id: entity.id })
  await db.insert(company).values({ entityId: ent.id })
  return ent.id
}

async function aPerson(name: string, email: string): Promise<string> {
  const [ent] = await db
    .insert(entity)
    .values({ kind: 'person', canonicalName: name })
    .returning({ id: entity.id })
  await db.insert(person).values({ entityId: ent.id })
  await db.insert(entityAlias).values({
    entityId: ent.id,
    kind: 'email',
    value: email,
    valueNorm: email.toLowerCase(),
  })
  return ent.id
}

const meta = (
  at: string,
  rsvp: MeetingMeta['rsvp'],
  status: MeetingMeta['status'] = 'scheduled',
): MeetingMeta => ({
  kind: 'meeting',
  ends_at: new Date(Date.parse(at) + 30 * 60_000).toISOString(),
  status,
  conference_url: null,
  organizer: Object.keys(rsvp).at(0) ?? null,
  recurring_instance_id: null,
  rsvp,
})

async function anInteraction(input: {
  kind: InteractionKind
  at: string
  records: Array<string>
  meta?: MeetingMeta
}): Promise<string> {
  const [row] = await db
    .insert(interaction)
    .values({
      kind: input.kind,
      subject: `${input.kind} at ${input.at}`,
      occurredAt: new Date(input.at),
      ...(input.meta === undefined ? {} : { meta: input.meta }),
    })
    .returning({ id: interaction.id })
  for (const entityId of input.records)
    await db
      .insert(interactionEntity)
      .values({ interactionId: row.id, entityId })
  return row.id
}

const sheet = (id: string) => Effect.runPromise(meetingSheetProgram(reader, id))

const AT = '2026-10-15T11:30:00.000Z'

describe('meetingSheetProgram: FIRST MEETING', () => {
  it('is the first meeting when nothing with its company came before, whatever comes after', async () => {
    const flent = await aCompany('Flent')
    const id = await anInteraction({
      kind: 'meeting',
      at: AT,
      records: [flent],
      meta: meta(AT, {}),
    })
    // Later meetings and a call after it do not take the stamp away.
    await anInteraction({
      kind: 'meeting',
      at: '2026-10-20T11:30:00.000Z',
      records: [flent],
      meta: meta('2026-10-20T11:30:00.000Z', {}),
    })
    await anInteraction({
      kind: 'call',
      at: '2026-10-16T09:00:00.000Z',
      records: [flent],
    })
    // An email before is not a meeting.
    await anInteraction({
      kind: 'email',
      at: '2026-10-01T09:00:00.000Z',
      records: [flent],
    })
    expect((await sheet(id)).firstMeeting).toBe(true)
  })

  it('is not when an earlier meeting or call was with its company; a cancelled one does not count', async () => {
    const flent = await aCompany('Flent')
    const lattice = await aCompany('Lattice')
    const id = await anInteraction({
      kind: 'meeting',
      at: AT,
      records: [flent],
      meta: meta(AT, {}),
    })
    const other = await anInteraction({
      kind: 'meeting',
      at: AT,
      records: [lattice],
      meta: meta(AT, {}),
    })
    await anInteraction({
      kind: 'call',
      at: '2026-10-02T09:00:00.000Z',
      records: [flent],
    })
    await anInteraction({
      kind: 'meeting',
      at: '2026-10-03T09:00:00.000Z',
      records: [lattice],
      meta: meta('2026-10-03T09:00:00.000Z', {}, 'cancelled'),
    })
    expect((await sheet(id)).firstMeeting).toBe(false)
    expect((await sheet(other)).firstMeeting).toBe(true)
  })

  it('carries no stamp with no company to be first with', async () => {
    const id = await anInteraction({
      kind: 'meeting',
      at: AT,
      records: [],
      meta: meta(AT, {}),
    })
    expect((await sheet(id)).firstMeeting).toBe(false)
  })
})

describe('meetingSheetProgram: NEW', () => {
  it('marks a person new only when nothing with them came before the start', async () => {
    const flent = await aCompany('Flent')
    const ana = await aPerson('Ana Reyes', 'ana@flent.io')
    const ben = await aPerson('Ben Ito', 'ben@flent.io')
    await aPerson('Cara Lim', 'cara@flent.io')
    const id = await anInteraction({
      kind: 'meeting',
      at: AT,
      records: [flent, ana, ben],
      meta: meta(AT, {
        'ana@flent.io': 'accepted',
        'ben@flent.io': 'tentative',
        'cara@flent.io': 'needs_action',
        'dev@flent.io': 'declined',
        [FIXTURE_ACTOR.email]: 'accepted',
      }),
    })
    // Ana wrote before; Ben only after.
    await anInteraction({
      kind: 'email',
      at: '2026-10-10T09:00:00.000Z',
      records: [ana],
    })
    await anInteraction({
      kind: 'email',
      at: '2026-10-16T09:00:00.000Z',
      records: [ben],
    })
    // Cara was invited to an earlier meeting; Dev to a later one only.
    await anInteraction({
      kind: 'meeting',
      at: '2026-10-05T09:00:00.000Z',
      records: [],
      meta: meta('2026-10-05T09:00:00.000Z', { 'cara@flent.io': 'accepted' }),
    })
    await anInteraction({
      kind: 'meeting',
      at: '2026-10-25T09:00:00.000Z',
      records: [],
      meta: meta('2026-10-25T09:00:00.000Z', { 'dev@flent.io': 'accepted' }),
    })
    const people = (await sheet(id)).people
    const isNew = Object.fromEntries(people.map((p) => [p.email, p.new]))
    expect(isNew).toEqual({
      'ana@flent.io': false,
      'ben@flent.io': true,
      'cara@flent.io': false,
      'dev@flent.io': true,
      // A member is never new.
      [FIXTURE_ACTOR.email]: false,
    })
    expect(people.find((p) => p.email === FIXTURE_ACTOR.email)?.you).toBe(true)
    expect(people.find((p) => p.email === 'ana@flent.io')?.host).toBe(true)
  })
})

type Visibility = 'private' | 'shared'

async function aMember(name: string): Promise<string> {
  const row = (
    await db
      .insert(user)
      .values({
        id: `member-${randomUUID().slice(0, 8)}`,
        name,
        email: `${randomUUID().slice(0, 8)}@fund.example`,
      })
      .returning({ id: user.id })
  ).at(0)
  if (row === undefined) throw new Error('member insert returned nothing')
  return row.id
}

/** A note entity; `createdAt` orders it among the sheet's notes. */
async function aNote(input: {
  authorId: string
  visibility: Visibility
  title: string
  createdAt?: string
}): Promise<string> {
  const ent = (
    await db
      .insert(entity)
      .values({
        kind: 'note',
        canonicalName: input.title,
        ...(input.createdAt === undefined
          ? {}
          : { createdAt: new Date(input.createdAt) }),
      })
      .returning({ id: entity.id })
  ).at(0)
  if (ent === undefined) throw new Error('note insert returned nothing')
  await db.insert(note).values({
    entityId: ent.id,
    title: input.title,
    bodyMd: `${input.title} body`,
    authorId: input.authorId,
    visibility: input.visibility,
  })
  return ent.id
}

/**
 * Interactions on `recordId`, each with a body note by `authorId` at its
 * visibility, written in one batch so a test can lay down many cheaply.
 */
async function interactionsWithBodies(
  recordId: string,
  rows: ReadonlyArray<{
    kind: InteractionKind
    at: string
    authorId: string
    visibility: Visibility
  }>,
): Promise<Array<string>> {
  const ents = await db
    .insert(entity)
    .values(rows.map((r) => ({ kind: 'note' as const, canonicalName: r.at })))
    .returning({ id: entity.id })
  await db.insert(note).values(
    rows.map((r, i) => ({
      entityId: ents[i].id,
      title: r.at,
      bodyMd: `body of ${r.kind} at ${r.at}`,
      authorId: r.authorId,
      visibility: r.visibility,
    })),
  )
  const made = await db
    .insert(interaction)
    .values(
      rows.map((r, i) => ({
        kind: r.kind,
        subject: `${r.kind} at ${r.at}`,
        occurredAt: new Date(r.at),
        noteId: ents[i].id,
      })),
    )
    .returning({ id: interaction.id })
  await db
    .insert(interactionEntity)
    .values(made.map((m) => ({ interactionId: m.id, entityId: recordId })))
  return made.map((m) => m.id)
}

/** A meeting on `recordId`, after every row the tests lay down before it. */
const aMeetingOn = (recordId: string) =>
  anInteraction({
    kind: 'meeting',
    at: AT,
    records: [recordId],
    meta: meta(AT, {}),
  })

const recentIds = async (readerId: string, meetingId: string) =>
  (
    await Effect.runPromise(meetingSheetProgram({ id: readerId }, meetingId))
  ).recent.rows.map((r) => r.id)

/** `2026-09-01T00:00Z` plus `n` hours: past, distinct, ordered by `n`. */
const hour = (n: number) =>
  new Date(Date.parse('2026-09-01T00:00:00.000Z') + n * 3_600_000).toISOString()

describe('meetingSheetProgram: Recent counts only what the reader may read', () => {
  it("finds an older readable call under a page of another member's private emails", async () => {
    const owner = await aMember('Mailbox Owner')
    const flent = await aCompany('Flent')
    const [call] = await interactionsWithBodies(flent, [
      { kind: 'call', at: hour(0), authorId: reader.id, visibility: 'shared' },
    ])
    const emails = await interactionsWithBodies(
      flent,
      Array.from({ length: 20 }, (_, n) => ({
        kind: 'email' as const,
        at: hour(1 + n),
        authorId: owner,
        visibility: 'private' as const,
      })),
    )
    const id = await aMeetingOn(flent)

    expect(await recentIds(reader.id, id)).toEqual([call])
    // The owner reads their own mail, newest first.
    expect(await recentIds(owner, id)).toEqual(
      emails.slice(-RECENT_ROWS).reverse(),
    )
  })

  it('keeps an interaction with no body note', async () => {
    const flent = await aCompany('Flent')
    const bare = await anInteraction({
      kind: 'call',
      at: hour(0),
      records: [flent],
    })
    const id = await aMeetingOn(flent)
    expect(await recentIds(reader.id, id)).toEqual([bare])
  })

  it('finds an older shared note under newer notes private to another member', async () => {
    const other = await aMember('Other Partner')
    const flent = await aCompany('Flent')
    const shared = await aNote({
      authorId: other,
      visibility: 'shared',
      title: 'Shared take',
      createdAt: hour(0),
    })
    const privates = []
    for (let n = 1; n <= RECENT_ROWS; n++)
      privates.push(
        await aNote({
          authorId: other,
          visibility: 'private',
          title: `Private ${n}`,
          createdAt: hour(n),
        }),
      )
    await db.insert(link).values(
      [shared, ...privates].map((fromEntityId) => ({
        fromEntityId,
        toEntityId: flent,
        relation: 'tagged_in' as const,
      })),
    )
    const id = await aMeetingOn(flent)

    expect(await recentIds(reader.id, id)).toEqual([shared])
    expect(await recentIds(other, id)).toEqual(privates.slice().reverse())
  })

  it('returns exactly the readable rows, newest first, cut at the limit, for every privacy assignment', async () => {
    const other = await aMember('Other Partner')
    // A newer page of unreadable rows that, cut first, would leave the
    // assignment under test only two slots of the read.
    const FILLER = 18
    for (let mask = 0; mask < 32; mask++) {
      const record = await aCompany(`Case ${mask}`)
      const visibilities = Array.from({ length: 5 }, (_, n): Visibility =>
        (mask >> n) & 1 ? 'private' : 'shared',
      )
      const ids = await interactionsWithBodies(record, [
        ...visibilities.map((visibility, n) => ({
          kind: 'call' as const,
          at: hour(n),
          authorId: other,
          visibility,
        })),
        ...Array.from({ length: FILLER }, (_, n) => ({
          kind: 'email' as const,
          at: hour(10 + n),
          authorId: other,
          visibility: 'private' as const,
        })),
      ])
      const expected = ids
        .slice(0, 5)
        .filter((_, n) => visibilities[n] === 'shared')
        .reverse()
        .slice(0, RECENT_ROWS)
      const id = await aMeetingOn(record)
      expect(await recentIds(reader.id, id), `mask ${mask}`).toEqual(expected)
    }
  })
})
