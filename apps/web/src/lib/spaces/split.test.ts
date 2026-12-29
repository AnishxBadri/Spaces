import { randomUUID } from 'node:crypto'
import { Effect, Exit } from 'effect'
import { and, eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { company, entity, entitySpace, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { user } from '@spaces/db/schema/auth'
import { createSpaceRow } from '#/lib/server/shared'
import { getSpaceProgram } from './read'
import { ExampleLimitReached } from '@spaces/core/writes/filings/write'
import { MoveHereRefused, moveHereMessage, moveHereProgram } from './split'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

/**
 * Split by hand against the test database: Move here untags each
 * chosen company from the parent and tags it in the child — one
 * `space.untagged` and one `space.tagged` each — and moves only the
 * parent's own filings.
 */

const me = FIXTURE_ACTOR.id

async function aCompany(name: string): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

const file = (entityId: string, spaceId: string) =>
  db.insert(entitySpace).values({ entityId, spaceId, source: 'manual' })

const filedIn = async (entityId: string) =>
  (
    await db
      .select({ spaceId: entitySpace.spaceId })
      .from(entitySpace)
      .where(eq(entitySpace.entityId, entityId))
  ).map((r) => r.spaceId)

const lines = (entityIds: Array<string>) =>
  db
    .select({
      verb: activity.verb,
      subject: activity.subjectEntityId,
      object: activity.objectEntityId,
    })
    .from(activity)
    .where(
      and(
        inArray(activity.subjectEntityId, entityIds),
        inArray(activity.verb, ['space.tagged', 'space.untagged']),
      ),
    )

async function otherMember(): Promise<string> {
  const tag = randomUUID().slice(0, 8)
  const row = (
    await db
      .insert(user)
      .values({
        id: `split-${tag}`,
        name: 'The Other Partner',
        email: `split-${tag}@spaces.test`,
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('user insert returned nothing')
  return row.id
}

const NOTE_TITLE = 'Varda bridge terms'
const NOTE_TEXT = 'They would take a 20% discount to close by March.'

async function aPrivateNote(authorId: string): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: NOTE_TITLE, createdBy: authorId })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(note).values({
    entityId: row.id,
    title: NOTE_TITLE,
    bodyMd: NOTE_TEXT,
    authorId,
    visibility: 'private',
  })
  return row.id
}

/** In-space manufacturing with Materials under it, the demo's shape. */
async function demo() {
  const parent = await createSpaceRow('In-space manufacturing', null, me)
  const child = await createSpaceRow('Materials', parent, me)
  const varda = await aCompany('Varda')
  const forge = await aCompany('Space Forge')
  const stays = await aCompany('Astroforge')
  const inherited = await aCompany('Atomos')
  for (const id of [varda, forge, stays]) await file(id, parent)
  await file(inherited, child)
  return { parent, child, varda, forge, stays, inherited }
}

describe('Move here', () => {
  it('lists the parent’s direct filings only, never one filed via a subspace', async () => {
    const d = await demo()
    const spc = await Effect.runPromise(getSpaceProgram(d.parent, me))
    expect(spc.companies.map((c) => c.id).sort()).toEqual(
      [d.varda, d.forge, d.stays].sort(),
    )
    expect(spc.companies.map((c) => c.id)).not.toContain(d.inherited)
  })

  it('untags each chosen company from the parent and tags it in the child, one event each', async () => {
    const d = await demo()
    const moved = await Effect.runPromise(
      moveHereProgram(me, {
        fromSpaceId: d.parent,
        toSpaceId: d.child,
        entityIds: [d.varda, d.forge],
      }),
    )
    expect(moved.moved.sort()).toEqual([d.varda, d.forge].sort())
    // A `filed` event per new tag, dispatched by the server fn after commit.
    expect(moved.emits).toHaveLength(2)

    expect(await filedIn(d.varda)).toEqual([d.child])
    expect(await filedIn(d.forge)).toEqual([d.child])
    expect(await filedIn(d.stays)).toEqual([d.parent])

    const history = await lines([d.varda, d.forge, d.stays])
    for (const id of [d.varda, d.forge]) {
      const mine = history.filter((h) => h.subject === id)
      expect(mine).toHaveLength(2)
      expect(mine).toContainEqual({
        verb: 'space.untagged',
        subject: id,
        object: d.parent,
      })
      expect(mine).toContainEqual({
        verb: 'space.tagged',
        subject: id,
        object: d.child,
      })
    }
    expect(history.filter((h) => h.subject === d.stays)).toEqual([])
  })

  it('refuses whole when a chosen company is not filed in the parent itself', async () => {
    const d = await demo()
    const failure = await Effect.runPromise(
      moveHereProgram(me, {
        fromSpaceId: d.parent,
        toSpaceId: d.child,
        entityIds: [d.varda, d.inherited],
      }).pipe(Effect.flip),
    )
    expect(failure).toBeInstanceOf(MoveHereRefused)
    expect(await filedIn(d.varda)).toEqual([d.parent])
    expect(await lines([d.varda, d.inherited])).toEqual([])
  })

  it('refuses a target that is not a subspace of the space', async () => {
    const d = await demo()
    const elsewhere = await createSpaceRow('Elsewhere', null, me)
    const failure = await Effect.runPromise(
      moveHereProgram(me, {
        fromSpaceId: d.parent,
        toSpaceId: elsewhere,
        entityIds: [d.varda],
      }).pipe(Effect.flip),
    )
    expect(failure).toBeInstanceOf(MoveHereRefused)
    expect(await filedIn(d.varda)).toEqual([d.parent])
  })

  it('moves another member’s private note with the space and shows the mover neither its name nor its text', async () => {
    const d = await demo()
    const other = await otherMember()
    const memo = await aPrivateNote(other)
    await file(memo, d.parent)

    // The picker the mover chooses from lists companies; the note is not in it.
    const before = await Effect.runPromise(getSpaceProgram(d.parent, me))
    expect(before.companies.map((c) => c.id)).not.toContain(memo)
    expect(JSON.stringify(before)).not.toContain(NOTE_TITLE)
    expect(JSON.stringify(before)).not.toContain(NOTE_TEXT)

    const moved = await Effect.runPromise(
      moveHereProgram(me, {
        fromSpaceId: d.parent,
        toSpaceId: d.child,
        entityIds: [d.varda, memo],
      }),
    )
    expect(await filedIn(memo)).toEqual([d.child])
    expect(moved.moved.sort()).toEqual([d.varda, memo].sort())
    // A note owes no `filed` event; Varda's is the only one.
    expect(moved.emits).toHaveLength(1)
    expect(JSON.stringify(moved)).not.toContain(NOTE_TITLE)
    expect(JSON.stringify(moved)).not.toContain(NOTE_TEXT)

    // Neither space page shows the mover the note afterwards.
    for (const spaceId of [d.parent, d.child]) {
      const page = JSON.stringify(
        await Effect.runPromise(getSpaceProgram(spaceId, me)),
      )
      expect(page).not.toContain(NOTE_TITLE)
      expect(page).not.toContain(NOTE_TEXT)
    }

    // Its author finds it filed in the subspace it followed.
    const theirs = await Effect.runPromise(getSpaceProgram(d.child, other))
    expect(theirs.filed.map((f) => f.id)).toEqual([memo])
  })
})

describe('Move here and a placement', () => {
  it('moves an adjacent placement with its strength and reason, as the mover’s pin', async () => {
    const parent = await createSpaceRow('Energy', null, me)
    const child = await createSpaceRow('Storage', parent, me)
    const id = await aCompany('Orbit Resale')
    await db.insert(entitySpace).values({
      entityId: id,
      spaceId: parent,
      source: 'ai',
      createdBy: null,
      strength: 'adjacent',
      reason: { model: 'stand-in', passage: 'doc:x#0' },
    })
    await Effect.runPromise(
      moveHereProgram(me, {
        fromSpaceId: parent,
        toSpaceId: child,
        entityIds: [id],
      }),
    )
    const moved = await db
      .select()
      .from(entitySpace)
      .where(eq(entitySpace.entityId, id))
    expect(moved).toEqual([
      expect.objectContaining({
        spaceId: child,
        source: 'manual',
        createdBy: me,
        strength: 'adjacent',
        reason: { model: 'stand-in', passage: 'doc:x#0' },
      }),
    ])
    expect((await lines([id])).map((l) => [l.verb, l.object]).sort()).toEqual([
      ['space.tagged', child],
      ['space.untagged', parent],
    ])
  })

  it('refuses a sixth example in the subspace as itself, moving nothing', async () => {
    const parent = await createSpaceRow('Energy', null, me)
    const child = await createSpaceRow('Storage', parent, me)
    const mark = (entityId: string, spaceId: string) =>
      db
        .update(entitySpace)
        .set({ isExample: true })
        .where(
          and(
            eq(entitySpace.entityId, entityId),
            eq(entitySpace.spaceId, spaceId),
          ),
        )
    for (let i = 0; i < 5; i++) {
      const id = await aCompany(`Cobalt ${i}`)
      await file(id, child)
      await mark(id, child)
    }
    const sixth = await aCompany('Dynamo')
    await file(sixth, parent)
    await mark(sixth, parent)
    const exit = await Effect.runPromiseExit(
      moveHereProgram(me, {
        fromSpaceId: parent,
        toSpaceId: child,
        entityIds: [sixth],
      }),
    )
    if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
    const reason = exit.cause.reasons.find((r) => r._tag === 'Fail')
    if (reason?._tag !== 'Fail') throw new Error('expected a typed failure')
    expect(reason.error).toBeInstanceOf(ExampleLimitReached)
    expect(moveHereMessage(reason.error)).toBe(
      'A space marks 5 examples at most',
    )
    expect(await filedIn(sixth)).toEqual([parent])
  })
})
