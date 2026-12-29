import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { company, entity, entitySpace, space } from '@spaces/db/schema'
import { setSpaceCriteriaLine } from '@spaces/core/writes/standing/write'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { toolRegistry } from './registry'

/**
 * `list_spaces` against the database: rolled-up counts with each company
 * once, `under` resolved as `query_records` resolves a space, archived
 * branches gone, a sensitive space named and nothing more, and the call as
 * Ask makes it.
 */

const tag = randomUUID().slice(0, 6)
const ask = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'ask' as const, runId: null },
}

const call = async (input: unknown) => {
  const exit = await Effect.runPromiseExit(
    toolRegistry.call('list_spaces', ask, input),
  )
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  const answer = exit.value
  const value = answer.value
  if (
    typeof value !== 'object' ||
    value === null ||
    !('outline' in value) ||
    typeof value.outline !== 'string'
  )
    throw new Error('no outline')
  return { ...answer, outline: value.outline, value }
}

const refusal = async (input: unknown) => {
  const exit = await Effect.runPromiseExit(
    toolRegistry.call('list_spaces', ask, input),
  )
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
  const failure = Cause.findErrorOption(exit.cause)
  return Option.isSome(failure) ? failure.value.message : ''
}

let slugs = 0
async function aSpace(
  name: string,
  parent?: { id: string; path: string },
  sensitive = false,
) {
  slugs += 1
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `${name}${tag}`, sensitive })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no space')
  const slug = `ls${tag}${String(slugs)}`
  const path = parent === undefined ? slug : `${parent.path}.${slug}`
  await db
    .insert(space)
    .values({ entityId: row.id, parentId: parent?.id ?? null, slug, path })
  return { id: row.id, path }
}

async function aCompany(name: string, spaces: ReadonlyArray<{ id: string }>) {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: `${name} ${tag}` })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no company')
  await db.insert(company).values({ entityId: row.id })
  for (const s of spaces)
    await db.insert(entitySpace).values({ entityId: row.id, spaceId: s.id })
  return row.id
}

let energy: { id: string; path: string }
let storage: { id: string; path: string }
let secret: { id: string; path: string }
let secretKid: { id: string; path: string }

beforeAll(async () => {
  energy = await aSpace('Energy')
  storage = await aSpace('Storage', energy)
  const cells = await aSpace('Cells', storage)
  await aSpace('Anodes', cells)
  await aSpace('Grid', energy)
  const archived = await aSpace('Old', energy)
  const archivedKid = await aSpace('OldKid', archived)
  secret = await aSpace('Secret', energy, true)
  secretKid = await aSpace('Vault', secret)
  await db
    .update(space)
    .set({ archivedAt: new Date() })
    .where(eq(space.entityId, archived.id))
  await db.transaction((tx) =>
    setSpaceCriteriaLine(
      tx,
      FIXTURE_ACTOR.id,
      energy.id,
      'Generation, storage and grid\nSecond line',
    ),
  )
  await db.transaction((tx) =>
    setSpaceCriteriaLine(tx, FIXTURE_ACTOR.id, secret.id, 'The hidden thesis'),
  )

  const both = await aCompany('Both', [energy, storage])
  await aCompany('Celled', [cells])
  const merged = await aCompany('Merged', [storage])
  await db
    .update(entity)
    .set({ mergedIntoId: both })
    .where(eq(entity.id, merged))
  const gone = await aCompany('Gone', [storage])
  await db
    .update(entity)
    .set({ archivedAt: new Date() })
    .where(eq(entity.id, gone))
  await aCompany('Shelved', [archivedKid])
  await aCompany('Hidden', [secretKid])
})

describe('list_spaces', () => {
  it('with no arguments reads the top two levels, each company counted once, archived and sensitive held back', async () => {
    const out = await call({})
    const lines = out.outline.split('\n')
    expect(lines).toContain(
      `Energy${tag} · 2 companies · ${energy.id} · Generation, storage and grid`,
    )
    expect(lines).toContain(`  Storage${tag} · 2 companies · ${storage.id}`)
    expect(lines).toContain(`    2 more under Storage${tag}`)
    expect(lines).toContain(`  Secret${tag} · ${secret.id} · sensitive`)
    expect(lines).toContain(`    1 more under Secret${tag}`)
    expect(out.outline).not.toContain(`Old${tag}`)
    expect(out.outline).not.toContain(`OldKid${tag}`)
    expect(out.outline).not.toContain('hidden thesis')
    expect(out.touches).toContain(energy.id)
    expect(out.touches).not.toContain(secret.id)
    expect(out.input).toBe('spaces')
    expect(out.value).toMatchObject({ folded: true })
  })

  it('under a space reads its branch, a sensitive child named and nothing more', async () => {
    const out = await call({ under: `Energy${tag}`, depth: 3 })
    expect(out.outline.split('\n')).toEqual([
      `Energy${tag} · 2 companies · ${energy.id} · Generation, storage and grid`,
      `  Grid${tag} · 0 companies · ${(await idOf(`Grid${tag}`)) ?? ''}`,
      `  Secret${tag} · ${secret.id} · sensitive`,
      `    Vault${tag} · ${secretKid.id} · sensitive`,
      `  Storage${tag} · 2 companies · ${storage.id}`,
      `    Cells${tag} · 1 company · ${(await idOf(`Cells${tag}`)) ?? ''}`,
      `      1 more under Cells${tag}`,
    ])
    expect(out.value).toMatchObject({ shown: 6, total: 7, folded: true })
    expect(out.found).toBe(6)
    expect(out.touches).not.toContain(secretKid.id)
    expect(out.input).toBe(`spaces under Energy${tag}`)
  })

  it('folds a branch wider than the budget, every folded space counted once', async () => {
    const out = await call({ under: energy.id, depth: 6, budget: 500 })
    expect(out.outline.length).toBeLessThanOrEqual(500)
    const folded = [...out.outline.matchAll(/(\d+) more under /g)].reduce(
      (n, m) => n + Number(m[1]),
      0,
    )
    expect(out.value).toMatchObject({ total: 7, folded: true })
    expect(out.found ?? 0).toBeGreaterThan(0)
    expect((out.found ?? 0) + folded).toBe(7)
  })

  it('refuses an unknown, a shared and an archived space as query_records does', async () => {
    expect(await refusal({ under: 'Nowhere' })).toBe('No space "Nowhere"')
    await aSpace('Twin')
    await aSpace('Twin')
    expect(await refusal({ under: `Twin${tag}` })).toMatch(
      new RegExp(`^2 spaces are named "Twin${tag}" — ask again by id`),
    )
    expect(await refusal({ under: `Old${tag}` })).toBe(
      `The space "Old${tag}" is archived`,
    )
  })
})

describe('list_spaces counts', () => {
  it('count no adjacent filing, and a company held below still once', async () => {
    const before = await call({ under: energy.id, depth: 3 })
    const grid = await idOf(`Grid${tag}`)
    if (grid === undefined) throw new Error('no grid')
    const reseller = await aCompany('Reseller', [])
    await db.insert(entitySpace).values([
      { entityId: reseller, spaceId: grid, strength: 'adjacent' },
      { entityId: reseller, spaceId: storage.id, strength: 'adjacent' },
    ])
    expect((await call({ under: energy.id, depth: 3 })).outline).toBe(
      before.outline,
    )
  })
})

async function idOf(name: string) {
  return (
    await db
      .select({ id: entity.id })
      .from(entity)
      .where(eq(entity.canonicalName, name))
  ).at(0)?.id
}
