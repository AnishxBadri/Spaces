import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  entity,
  entitySpace,
  space,
  standingLine,
  suggestion,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { setSpaceCriteriaLine } from '../standing/write'
import {
  EXAMPLES_PER_SPACE,
  ExampleLimitReached,
  ExampleRefused,
  FilingNotFound,
  FilingPinned,
  fileByPerson,
  keepPlacement,
  markPlacementWrong,
  moveFiling,
  placeByApp,
  setPlacementExample,
  unfileByPerson,
  unplaceByApp,
} from './write'
import type { AppPlacement, PlacementStrength } from './write'

/**
 * The filing writer on the test database: a person's pin against the app's
 * placement, `Keep`, `Wrong` and its refusal until the criteria change, and
 * the five examples of a space.
 */

let me = ''
const tag = randomUUID().slice(0, 8)
let spaceCount = 0

const aSpace = async (name: string) => {
  const e = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!e) throw new Error('no space')
  const slug = `${name.toLowerCase().replace(/\W+/g, '_')}_${tag}_${++spaceCount}`
  await db
    .insert(space)
    .values({ entityId: e.id, parentId: null, slug, path: slug })
  return e.id
}

const aRecord = async (name: string, kind: 'company' | 'note' = 'company') => {
  const e = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!e) throw new Error('no record')
  return e.id
}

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

const placement = (
  entityId: string,
  spaceId: string,
  strength: PlacementStrength = 'does',
): AppPlacement => ({
  entityId,
  spaceId,
  strength,
  reason: { model: 'stand-in', passage: 'doc:x#0' },
  reasonExampleId: null,
  confidence: 0.7,
})

const place = (p: AppPlacement) => db.transaction((tx) => placeByApp(tx, p))
const pin = (entityId: string, spaceId: string) =>
  db.transaction((tx) => fileByPerson(tx, { entityId, spaceId, createdBy: me }))
const wrong = (entityId: string, spaceId: string) =>
  db.transaction((tx) =>
    markPlacementWrong(tx, { entityId, spaceId, actorId: me }),
  )
const example = (entityId: string, spaceId: string, isExample: boolean) =>
  db.transaction((tx) =>
    setPlacementExample(tx, { entityId, spaceId, isExample }),
  )

beforeAll(async () => {
  const u = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!u) throw new Error('the core seed has a fixture user')
  me = u.id
})

describe('a person’s filing and the app’s', () => {
  it('writes a person’s filing as their pin, and the app’s as its own row', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    const b = await aRecord('Brine Power')
    expect((await pin(a, sp)).outcome).toBe('new')
    expect(await filing(a, sp)).toMatchObject({
      source: 'manual',
      createdBy: me,
    })
    const placed = await place(placement(b, sp, 'adjacent'))
    expect(placed.outcome).toBe('placed')
    expect(placed.emit).toMatchObject({ name: 'filed', entityId: b })
    expect(await filing(b, sp)).toMatchObject({
      source: 'ai',
      createdBy: null,
      strength: 'adjacent',
      reason: { model: 'stand-in', passage: 'doc:x#0' },
      confidence: expect.closeTo(0.7),
    })
  })

  it('leaves a pin as it was when the app would place there', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await pin(a, sp)
    const before = await filing(a, sp)
    expect((await place(placement(a, sp, 'adjacent'))).outcome).toBe('pinned')
    expect(
      await db.transaction((tx) =>
        unplaceByApp(tx, { entityId: a, spaceId: sp }),
      ),
    ).toBe(false)
    expect(await filing(a, sp)).toEqual(before)
  })

  it('treats a suggestion a person accepted before placements as a pin', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await db
      .insert(entitySpace)
      .values({ entityId: a, spaceId: sp, source: 'ai', createdBy: me })
    const before = await filing(a, sp)
    expect((await place(placement(a, sp, 'adjacent'))).outcome).toBe('pinned')
    expect(await filing(a, sp)).toEqual(before)
    await expect(wrong(a, sp)).rejects.toBeInstanceOf(FilingPinned)
  })

  it('makes the app’s row a pin when a person files the record there', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await place(placement(a, sp, 'adjacent'))
    expect(await pin(a, sp)).toEqual({ outcome: 'pinned', emit: null })
    expect(await filing(a, sp)).toMatchObject({
      source: 'manual',
      createdBy: me,
      strength: 'adjacent',
    })
    expect((await pin(a, sp)).outcome).toBe('held')
  })
})

/** A small seeded generator, so a failing sequence replays from its seed. */
function rng(seed: number) {
  let s = seed >>> 0
  return (n: number) => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) % n) | 0
  }
}

describe('no app write changes or removes a pin', () => {
  it('holds over random sequences of app and person writes', async () => {
    const spaces = [await aSpace('Grid storage'), await aSpace('Wind')]
    for (let seed = 1; seed <= 30; seed++) {
      const pick = rng(seed)
      const records = [
        await aRecord(`Ampere ${seed}`),
        await aRecord(`Brine ${seed}`),
        await aRecord(`Cobalt ${seed}`),
      ]
      // Each pin as it stood when a person last wrote it.
      const pins = new Map<string, Awaited<ReturnType<typeof filing>>>()
      const key = (e: string, s: string) => `${e}:${s}`
      const ops: Array<string> = []
      for (let step = 0; step < 14; step++) {
        const e = records[pick(records.length)]
        const s = spaces[pick(spaces.length)]
        const op = ['place', 'place', 'unplace', 'pin', 'keep', 'unfile'][
          pick(6)
        ]
        ops.push(`${op}(${records.indexOf(e)},${spaces.indexOf(s)})`)
        if (op === 'place')
          await place(placement(e, s, pick(2) === 0 ? 'does' : 'adjacent'))
        else if (op === 'unplace')
          await db.transaction((tx) =>
            unplaceByApp(tx, { entityId: e, spaceId: s }),
          )
        else if (op === 'pin') await pin(e, s)
        else if (op === 'keep')
          await db
            .transaction((tx) =>
              keepPlacement(tx, { entityId: e, spaceId: s, actorId: me }),
            )
            .catch((cause: unknown) => {
              if (!(cause instanceof FilingNotFound)) throw cause
            })
        else
          await db.transaction((tx) =>
            unfileByPerson(tx, { entityId: e, spaceId: s }),
          )
        if (op === 'pin' || op === 'keep') {
          const row = await filing(e, s)
          if (row !== undefined && row.source === 'manual')
            pins.set(key(e, s), row)
        }
        if (op === 'unfile') pins.delete(key(e, s))
        for (const [k, held] of pins) {
          const [pe, ps] = k.split(':')
          expect(
            await filing(pe, ps),
            `seed ${seed}: ${ops.join(' ')}`,
          ).toEqual(held)
        }
      }
    }
  })
})

describe('Keep', () => {
  it('turns the app’s row into the presser’s pin, and leaves a pin alone', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await place(placement(a, sp, 'adjacent'))
    const keep = () =>
      db.transaction((tx) =>
        keepPlacement(tx, { entityId: a, spaceId: sp, actorId: me }),
      )
    expect(await keep()).toEqual({ kept: true })
    expect(await filing(a, sp)).toMatchObject({
      source: 'manual',
      createdBy: me,
      strength: 'adjacent',
    })
    const kept = await filing(a, sp)
    expect(await keep()).toEqual({ kept: false })
    expect(await filing(a, sp)).toEqual(kept)
  })

  it('refuses a filing that is not there', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await expect(
      db.transaction((tx) =>
        keepPlacement(tx, { entityId: a, spaceId: sp, actorId: me }),
      ),
    ).rejects.toBeInstanceOf(FilingNotFound)
  })
})

describe('Wrong', () => {
  /** A space whose criteria were set an hour ago, so a refusal decided now follows them. */
  const aJudgedSpace = async () => {
    const sp = await aSpace('Grid storage')
    await db.transaction((tx) =>
      setSpaceCriteriaLine(tx, me, sp, 'Makes grid batteries, not resellers.'),
    )
    await db
      .update(standingLine)
      .set({ createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(standingLine.spaceId, sp))
    return sp
  }

  it('takes the app’s row out and records the person’s refusal', async () => {
    const sp = await aJudgedSpace()
    const a = await aRecord('Ampere Cells')
    await place(placement(a, sp))
    const { suggestionId } = await wrong(a, sp)
    expect(await filing(a, sp)).toBeUndefined()
    const refusal = (
      await db.select().from(suggestion).where(eq(suggestion.id, suggestionId))
    ).at(0)
    expect(refusal).toMatchObject({
      entityId: a,
      kind: 'space_tag',
      status: 'rejected',
      decidedBy: me,
      payload: { spaceId: sp, label: 'Grid storage' },
    })
  })

  it('keeps the app out without a criteria change, and lets it back after one', async () => {
    const sp = await aJudgedSpace()
    const a = await aRecord('Ampere Cells')
    await place(placement(a, sp))
    await wrong(a, sp)
    expect((await place(placement(a, sp))).outcome).toBe('refused')
    expect(await filing(a, sp)).toBeUndefined()

    await db.transaction((tx) =>
      setSpaceCriteriaLine(tx, me, sp, 'Makes grid batteries or their cells.'),
    )
    expect((await place(placement(a, sp))).outcome).toBe('placed')
    expect(await filing(a, sp)).toMatchObject({ source: 'ai' })
  })

  it('refuses a pin, and a filing that is not there', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await expect(wrong(a, sp)).rejects.toBeInstanceOf(FilingNotFound)
    await pin(a, sp)
    await expect(wrong(a, sp)).rejects.toBeInstanceOf(FilingPinned)
    expect(await filing(a, sp)).toMatchObject({ source: 'manual' })
  })
})

describe('examples', () => {
  it('marks only a pinned company', async () => {
    const sp = await aSpace('Grid storage')
    const placed = await aRecord('Ampere Cells')
    const memo = await aRecord('Storage thesis', 'note')
    await place(placement(placed, sp))
    await expect(example(placed, sp, true)).rejects.toEqual(
      new ExampleRefused({ reason: 'not_pinned' }),
    )
    await pin(memo, sp)
    await expect(example(memo, sp, true)).rejects.toEqual(
      new ExampleRefused({ reason: 'not_company' }),
    )
    await expect(
      example(await aRecord('Brine'), sp, true),
    ).rejects.toBeInstanceOf(FilingNotFound)
  })

  it('marks five in one space and refuses a sixth until one is unmarked', async () => {
    const sp = await aSpace('Grid storage')
    const other = await aSpace('Wind')
    const ids: Array<string> = []
    for (let i = 0; i <= EXAMPLES_PER_SPACE; i++) {
      const id = await aRecord(`Ampere ${i}`)
      await pin(id, sp)
      ids.push(id)
    }
    for (const id of ids.slice(0, EXAMPLES_PER_SPACE))
      expect(await example(id, sp, true)).toEqual({ changed: true })
    const sixth = ids[EXAMPLES_PER_SPACE]
    await expect(example(sixth, sp, true)).rejects.toBeInstanceOf(
      ExampleLimitReached,
    )
    expect((await filing(sixth, sp))?.isExample).toBe(false)
    // Another space keeps its own five.
    await pin(sixth, other)
    expect(await example(sixth, other, true)).toEqual({ changed: true })

    expect(await example(ids[0], sp, false)).toEqual({ changed: true })
    expect(await example(sixth, sp, true)).toEqual({ changed: true })
  })
})

describe('a placement racing a Wrong', () => {
  it('waits for the Wrong and then sees its refusal', async () => {
    const sp = await aSpace('Grid storage')
    const a = await aRecord('Ampere Cells')
    await place(placement(a, sp))

    // The Wrong runs and holds its transaction open until released.
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let wrongDone = () => {}
    const wronged = new Promise<void>((resolve) => {
      wrongDone = resolve
    })
    const wrongTx = db.transaction(async (tx) => {
      await markPlacementWrong(tx, { entityId: a, spaceId: sp, actorId: me })
      wrongDone()
      await held
    })
    await wronged

    // The placement starts while the Wrong is uncommitted.
    let pid = 0
    const placeTx = db.transaction(async (tx) => {
      pid = (
        await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      ).rows[0].pid
      return placeByApp(tx, placement(a, sp))
    })
    // Released only once the placement is seen waiting on a lock.
    for (;;) {
      if (pid !== 0) {
        const waiting = (
          await db.execute<{ w: string | null }>(
            sql`select wait_event_type as w from pg_stat_activity where pid = ${pid}`,
          )
        ).rows.at(0)?.w
        if (waiting === 'Lock') break
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    release()
    await wrongTx
    expect((await placeTx).outcome).toBe('refused')
    expect(await filing(a, sp)).toBeUndefined()
  })
})

describe('Move here', () => {
  const move = (entityId: string, fromSpaceId: string, toSpaceId: string) =>
    db.transaction((tx) =>
      moveFiling(tx, { entityId, fromSpaceId, toSpaceId, actorId: me }),
    )

  it('carries the strength, reason and example mark into the subspace as the mover’s pin', async () => {
    const from = await aSpace('Energy')
    const to = await aSpace('Storage')
    const placed = await aRecord('Ampere Cells')
    const example = await aRecord('Brine Power')
    await place(placement(placed, from, 'adjacent'))
    await pin(example, from)
    await db.transaction((tx) =>
      setPlacementExample(tx, {
        entityId: example,
        spaceId: from,
        isExample: true,
      }),
    )
    const before = await filing(placed, from)

    expect((await move(placed, from, to)).fresh).toBe(true)
    expect(await filing(placed, from)).toBeUndefined()
    expect(await filing(placed, to)).toMatchObject({
      source: 'manual',
      createdBy: me,
      strength: 'adjacent',
      reason: before?.reason,
      confidence: before?.confidence,
    })
    await move(example, from, to)
    expect(await filing(example, to)).toMatchObject({ isExample: true })
  })

  it('lets a moved pin win over a placement in the subspace, and refuses a sixth example', async () => {
    const from = await aSpace('Energy')
    const to = await aSpace('Storage')
    const a = await aRecord('Ampere Cells')
    await pin(a, from)
    await place(placement(a, to, 'adjacent'))
    expect(await move(a, from, to)).toMatchObject({ moved: true, fresh: false })
    expect(await filing(a, to)).toMatchObject({
      source: 'manual',
      createdBy: me,
      strength: 'does',
    })

    for (let i = 0; i < EXAMPLES_PER_SPACE; i++) {
      const id = await aRecord(`Cobalt ${i}`)
      await pin(id, to)
      await example(id, to, true)
    }
    const sixth = await aRecord('Dynamo')
    await pin(sixth, from)
    await example(sixth, from, true)
    await expect(move(sixth, from, to)).rejects.toBeInstanceOf(
      ExampleLimitReached,
    )
    expect(await filing(sixth, from)).toMatchObject({ isExample: true })
  })

  it('keeps the subspace’s own placement when a placement moves onto it', async () => {
    const from = await aSpace('Energy')
    const to = await aSpace('Storage')
    const a = await aRecord('Ampere Cells')
    await place(placement(a, from, 'adjacent'))
    await place({
      ...placement(a, to, 'does'),
      reason: { model: 'stand-in', passage: 'doc:y#1' },
    })
    expect(await move(a, from, to)).toMatchObject({ moved: true, fresh: false })
    expect(await filing(a, from)).toBeUndefined()
    expect(await filing(a, to)).toMatchObject({
      source: 'manual',
      createdBy: me,
      strength: 'does',
      reason: { model: 'stand-in', passage: 'doc:y#1' },
    })
  })
})
