import { Effect, Exit } from 'effect'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { company, entity, entitySpace, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { user } from '@spaces/db/schema/auth'
import {
  ExampleLimitReached,
  FilingPinned,
  placeByApp,
} from '@spaces/core/writes/filings/write'
import { createSpaceRow } from '#/lib/server/shared'
import { NoteNotFound } from '#/lib/notes/delete'
import {
  markPlacementWrongProgram,
  pinPlacementProgram,
  placementMessage,
  setPlacementExampleProgram,
} from './placement'
import { getSpaceProgram, listSpacesProgram } from './read'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A person's verdict on a filing, through the programs the server fns run,
 * and the counts an adjacent filing stays out of: the tree and the space
 * page's subspaces.
 */

const me = FIXTURE_ACTOR.id

async function aCompany(name: string): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, createdBy: me })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

const placeHere = (entityId: string, spaceId: string, adjacent = false) =>
  db.transaction((tx) =>
    placeByApp(tx, {
      entityId,
      spaceId,
      strength: adjacent ? 'adjacent' : 'does',
      reason: { model: 'stand-in' },
      reasonExampleId: null,
      confidence: null,
    }),
  )

const filing = async (entityId: string, spaceId: string) =>
  (
    await db
      .select()
      .from(entitySpace)
      .where(
        and(
          eq(entitySpace.entityId, entityId),
          eq(entitySpace.spaceId, spaceId),
        ),
      )
  ).at(0)

const failureOf = async <TValue, TError>(
  program: Effect.Effect<TValue, TError>,
) => {
  const exit = await Effect.runPromiseExit(program)
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
  const reason = exit.cause.reasons.find((r) => r._tag === 'Fail')
  if (reason?._tag !== 'Fail') throw new Error('expected a typed failure')
  return reason.error
}

describe('the verdict programs', () => {
  it('Keep pins the app’s placement for the presser', async () => {
    const sp = await createSpaceRow('Grid storage', null, me)
    const id = await aCompany('Ampere Cells')
    await placeHere(id, sp)
    expect(
      await Effect.runPromise(
        pinPlacementProgram({ entityId: id, spaceId: sp, actorId: me }),
      ),
    ).toEqual({ kept: true })
    expect(await filing(id, sp)).toMatchObject({
      source: 'manual',
      createdBy: me,
    })
  })

  it('Wrong takes the placement out with a history line, and refuses a pin', async () => {
    const sp = await createSpaceRow('Grid storage', null, me)
    const id = await aCompany('Ampere Cells')
    await placeHere(id, sp)
    const { suggestionId } = await Effect.runPromise(
      markPlacementWrongProgram({ entityId: id, spaceId: sp, actorId: me }),
    )
    expect(await filing(id, sp)).toBeUndefined()
    const lines = await db
      .select({ meta: activity.meta })
      .from(activity)
      .where(
        and(
          eq(activity.verb, 'space.untagged'),
          eq(activity.subjectEntityId, id),
          eq(activity.objectEntityId, sp),
        ),
      )
    expect(lines).toEqual([{ meta: { suggestionId } }])

    const pinned = await aCompany('Brine Power')
    await db
      .insert(entitySpace)
      .values({ entityId: pinned, spaceId: sp, createdBy: me })
    const refused = await failureOf(
      markPlacementWrongProgram({ entityId: pinned, spaceId: sp, actorId: me }),
    )
    expect(refused).toBeInstanceOf(FilingPinned)
    expect(placementMessage(refused)).toBe(
      'A person filed this; remove it from the space instead',
    )
  })

  it('Example refuses a sixth in one space with a typed error', async () => {
    const sp = await createSpaceRow('Grid storage', null, me)
    const ids: Array<string> = []
    for (let i = 0; i < 6; i++) {
      const id = await aCompany(`Ampere ${i}`)
      await db
        .insert(entitySpace)
        .values({ entityId: id, spaceId: sp, createdBy: me })
      ids.push(id)
    }
    const mark = (entityId: string) =>
      setPlacementExampleProgram({
        entityId,
        spaceId: sp,
        actorId: me,
        isExample: true,
      })
    for (const id of ids.slice(0, 5))
      expect(await Effect.runPromise(mark(id))).toEqual({ changed: true })
    const sixth = ids.at(5)
    if (sixth === undefined) throw new Error('no sixth')
    expect(await failureOf(mark(sixth))).toBeInstanceOf(ExampleLimitReached)
  })

  it('refuses another member’s private note as Not found', async () => {
    const sp = await createSpaceRow('Grid storage', null, me)
    const other = `placement-other-${sp.slice(0, 8)}`
    await db
      .insert(user)
      .values({ id: other, name: 'Other', email: `${other}@example.test` })
    const memo = (
      await db
        .insert(entity)
        .values({ kind: 'note', canonicalName: 'Private', createdBy: other })
        .returning({ id: entity.id })
    ).at(0)
    if (!memo) throw new Error('no note')
    await db.insert(note).values({
      entityId: memo.id,
      title: 'Private',
      bodyMd: '',
      kind: 'memo',
      authorId: other,
      visibility: 'private',
    })
    expect(
      await failureOf(
        pinPlacementProgram({ entityId: memo.id, spaceId: sp, actorId: me }),
      ),
    ).toBeInstanceOf(NoteNotFound)
  })
})

describe('the counts an adjacent filing stays out of', () => {
  it('leaves the tree and the space page’s subspaces as they were', async () => {
    const energy = await createSpaceRow('Energy', null, me)
    const storage = await createSpaceRow('Storage', energy, me)
    const held = await aCompany('Ampere Cells')
    await placeHere(held, storage)
    const counts = async () => {
      const tree = await Effect.runPromise(listSpacesProgram(me))
      const page = await Effect.runPromise(getSpaceProgram(energy, me))
      return {
        tree: tree
          .filter((s) => s.id === energy || s.id === storage)
          .map((s) => [s.name, s.companies]),
        children: page.children.map((c) => [c.name, c.companies]),
      }
    }
    const before = await counts()
    expect(before.children).toEqual([['Storage', 1]])

    const reseller = await aCompany('Orbit Resale')
    await placeHere(reseller, storage, true)
    await placeHere(reseller, energy, true)
    expect(await counts()).toEqual(before)
    // Still listed on its space's page, marked for the head to leave out.
    const page = await Effect.runPromise(getSpaceProgram(storage, me))
    expect(page.companies.map((c) => [c.name, c.strength]).sort()).toEqual([
      ['Ampere Cells', 'does'],
      ['Orbit Resale', 'adjacent'],
    ])
  })
})
