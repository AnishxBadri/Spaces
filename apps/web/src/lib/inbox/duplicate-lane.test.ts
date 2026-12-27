import { describe, expect, it, vi } from 'vitest'

/**
 * Review's duplicate lane reads both sides of every open pair. The read must
 * cost a fixed number of statements however many pairs are open, and each
 * side must be exactly what the single-record read answers for it.
 *
 * The test database is truncated and reseeded before the file, so there is
 * no cleanup here; the file's tests share one growing fixture.
 */

const LANE_SCOPE = { record: null, viewer: null, actionItems: false }

async function tools() {
  const { Effect } = await import('effect')
  const { and, count, eq, sql } = await import('drizzle-orm')
  const { db } = await import('@spaces/db')
  const schema = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { resolveEntity } = await import('@spaces/core/writes/entities/resolve')
  const { createSpaceRow } = await import('#/lib/server/shared')
  return {
    Effect,
    and,
    count,
    eq,
    sql,
    db,
    schema,
    user,
    resolveEntity,
    createSpaceRow,
  }
}

type Tools = Awaited<ReturnType<typeof tools>>

/**
 * The single-record read as it stood before the lane was batched, kept
 * verbatim in plain async form as the reference the batched read is held to.
 */
async function referenceSide(t: Tools, id: string) {
  const { db, schema, eq, and, count, sql } = t
  const { normalizeName } = await import('@spaces/sdk/identity')
  const { normalizeIdentityValue } =
    await import('@spaces/core/writes/entities/resolve')
  const { provenanceOf } =
    await import('@spaces/core/writes/entities/provenance')
  const { nonEmptyValueCount } = await import('./keeper')
  const { entity, objectDef, entityAlias, link, entitySpace, attribute } =
    schema
  const head = (
    await db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        kind: entity.kind,
        createdAt: entity.createdAt,
        objectId: entity.objectId,
        values: entity.values,
        objectSlug: objectDef.slug,
        objectSingular: objectDef.singular,
      })
      .from(entity)
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(eq(entity.id, id))
  ).at(0)
  if (!head) throw new Error('Record not found')
  const { objectId, values, ...card } = head
  const provenance = await provenanceOf(id)
  const aliases = await db
    .select({ kind: entityAlias.kind, valueNorm: entityAlias.valueNorm })
    .from(entityAlias)
    .where(eq(entityAlias.entityId, id))
  const mentionCount =
    (
      await db
        .select({ value: count() })
        .from(link)
        .where(and(eq(link.toEntityId, id), eq(link.relation, 'mentions')))
    ).at(0)?.value ?? 0
  const spaceRows = await db
    .select({ name: entity.canonicalName })
    .from(entitySpace)
    .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
    .where(eq(entitySpace.entityId, id))
  let identityDomain: string | null = null
  if (objectId !== null) {
    const def = (
      await db
        .select({ slug: attribute.slug })
        .from(attribute)
        .where(
          and(
            eq(attribute.objectId, objectId),
            eq(attribute.archived, false),
            sql`${attribute.options} ->> 'identityKey' = 'domain'`,
          ),
        )
        .limit(1)
    ).at(0)
    const raw = def ? values[def.slug] : undefined
    if (typeof raw === 'string' && raw.trim() !== '')
      identityDomain = normalizeIdentityValue('domain', raw) ?? raw.trim()
  }
  return {
    ...card,
    ...provenance,
    createdAt: card.createdAt.toISOString(),
    domains: aliases.filter((a) => a.kind === 'domain').map((a) => a.valueNorm),
    identityDomain,
    otherNames: aliases
      .filter(
        (a) => a.kind === 'name' && a.valueNorm !== normalizeName(card.name),
      )
      .map((a) => a.valueNorm),
    mentionCount,
    valueCount: nonEmptyValueCount(values),
    spaces: spaceRows.map((s) => s.name),
  }
}

/** Array fields whose order no ORDER BY defined before: compared as sets. */
const sorted = <T extends { domains: string[]; otherNames: string[] }>(
  side: T & { spaces: string[] },
) => ({
  ...side,
  domains: [...side.domains].sort(),
  otherNames: [...side.otherNames].sort(),
  spaces: [...side.spaces].sort(),
})

async function world() {
  const t = await tools()
  const { db, schema, user, resolveEntity, createSpaceRow, Effect } = t
  const me = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!me) throw new Error('the test seed has no user')

  const apollo = (
    await db
      .insert(schema.integration)
      .values({ capabilityId: 'apollo', version: '1.0.0' })
      .returning({ id: schema.integration.id })
  ).at(0)
  const mailbox = (
    await db
      .insert(schema.integration)
      .values({ capabilityId: 'core.mailbox', version: '1.0.0' })
      .returning({ id: schema.integration.id })
  ).at(0)
  if (!apollo || !mailbox) throw new Error('integration insert returned none')

  const harbour = await createSpaceRow('Harbour Lane', null, me.id)
  const quarry = await createSpaceRow('Quarry Lane', null, me.id)
  // The writer of every mention below.
  const scribe = (
    await resolveEntity({
      kind: 'company',
      name: 'Scribe Lane Holdings',
      source: { class: 'manual' },
    })
  ).entityId

  // The resolver may already have proposed a pair; the lane lists it once.
  const pair = async (a: string, b: string) => {
    const { or } = await import('drizzle-orm')
    const { duplicateCandidate: dc } = schema
    const held = (
      await db
        .select({ id: dc.id })
        .from(dc)
        .where(
          or(
            t.and(t.eq(dc.entityA, a), t.eq(dc.entityB, b)),
            t.and(t.eq(dc.entityA, b), t.eq(dc.entityB, a)),
          ),
        )
    ).at(0)
    if (held) return held.id
    const row = (
      await db
        .insert(dc)
        .values({
          entityA: a,
          entityB: b,
          score: 0.8,
          reason: { name_similarity: 'true' },
        })
        .returning({ id: dc.id })
    ).at(0)
    if (!row) throw new Error('pair insert returned no row')
    return row.id
  }

  let n = 0
  /** One pair of plain-ish companies, varied by `n` across the aspects. */
  const addPair = async () => {
    const i = n++
    const sources = [
      { class: 'manual' as const },
      { class: 'integration' as const, ref: apollo.id },
      { class: 'integration' as const, ref: mailbox.id },
    ]
    const make = async (side: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `Lanefill ${side} ${i}`,
          keys: { domain: `lanefill-${side}-${i}.example` },
          source: sources[(i + side.length) % sources.length],
        })
      ).entityId
    const a = await make('alpha')
    const b = await make('beta')
    await db.insert(schema.entityAlias).values({
      entityId: a,
      kind: 'name',
      value: `Lanefill Old ${i}`,
      valueNorm: `lanefill old ${i}`,
    })
    await db
      .insert(schema.entitySpace)
      .values({ entityId: b, spaceId: i % 2 === 0 ? harbour : quarry })
    await db
      .insert(schema.link)
      .values({ fromEntityId: scribe, toEntityId: a, relation: 'mentions' })
    return { id: await pair(a, b), a, b }
  }

  // The rich side: two domains, an extra name, two spaces, two mentions,
  // integration provenance.
  const rich = (
    await resolveEntity({
      kind: 'company',
      name: 'Riverbend Analytics Inc',
      keys: { domain: 'riverbend.example' },
      source: { class: 'integration', ref: apollo.id },
    })
  ).entityId
  await db.insert(schema.entityAlias).values([
    {
      entityId: rich,
      kind: 'domain',
      value: 'riverbend.io',
      valueNorm: 'riverbend.io',
    },
    {
      entityId: rich,
      kind: 'name',
      value: 'Riverbend Labs',
      valueNorm: 'riverbend labs',
    },
  ])
  await db.insert(schema.entitySpace).values([
    { entityId: rich, spaceId: harbour },
    { entityId: rich, spaceId: quarry },
  ])
  await db.insert(schema.link).values([
    { fromEntityId: scribe, toEntityId: rich, relation: 'mentions' },
    { fromEntityId: harbour, toEntityId: rich, relation: 'mentions' },
  ])

  // The custom side: an identity-domain value and no alias of its own.
  const { createObjectProgram, createRecordProgram } =
    await import('@spaces/core/writes/attributes/object-registry')
  const object = await Effect.runPromise(
    createObjectProgram({
      singular: 'Lane Vendor',
      plural: 'Lane Vendors',
      identityKeys: ['domain'],
      createdBy: me.id,
    }),
  )
  const holder = await Effect.runPromise(
    createRecordProgram({
      objectId: object.id,
      name: 'Riverbend Supply',
      values: { domain: 'riverbend-supply.example' },
      actor: { type: 'user', id: me.id },
      source: 'manual',
    }),
  )
  const custom = await Effect.runPromise(
    createRecordProgram({
      objectId: object.id,
      name: 'Riverbend Supply Co',
      values: { domain: 'https://Riverbend-Supply.example/' },
      actor: { type: 'user', id: me.id },
      source: 'manual',
    }),
  )

  // The bare side: no domain, no space, no mention, no extra name.
  const bare = (
    await resolveEntity({
      kind: 'company',
      name: 'Kestrel Works',
      source: { class: 'manual' },
    })
  ).entityId

  const richPair = await pair(rich, bare)
  // The custom record collided on create, so the sweep's pair may already
  // exist; this one is the lane's either way.
  const customPair = await pair(custom.id, holder.id)

  return {
    t,
    addPair,
    rich,
    bare,
    custom: custom.id,
    holder: holder.id,
    richPair,
    customPair,
  }
}

let fixture: Awaited<ReturnType<typeof world>> | undefined
const setup = async () => (fixture ??= await world())

/** Statements issued against the pool while `run` runs. */
async function statementsDuring<T>(t: Tools, run: () => Promise<T>) {
  const spy = vi.spyOn(t.db.$client, 'query')
  try {
    const out = await run()
    return { out, statements: spy.mock.calls.length }
  } finally {
    spy.mockRestore()
  }
}

const readLane = async (t: Tools) => {
  const { listInboxProgram } = await import('./queue')
  return (await t.Effect.runPromise(listInboxProgram(LANE_SCOPE))).filter(
    (r) => r.kind === 'duplicate_candidate',
  )
}

describe('the duplicate lane — what reading it costs', () => {
  it('issues the same number of statements for 2 open pairs as for 12', async () => {
    const f = await setup()
    const small = await statementsDuring(f.t, () => readLane(f.t))
    // The counter counts: the read is not free.
    expect(small.statements).toBeGreaterThan(0)
    const smallPairs = small.out.length

    for (let i = 0; i < 10; i++) await f.addPair()
    const large = await statementsDuring(f.t, () => readLane(f.t))
    // The resolver proposes its own pairs among similar names too, so the
    // lane holds at least the ten added.
    expect(large.out.length).toBeGreaterThanOrEqual(smallPairs + 10)
    expect(large.statements).toBe(small.statements)
  })
})

describe('the duplicate lane — each side is the single-record read', () => {
  it('deep-equals the reference read for every side of every pair', async () => {
    const f = await setup()
    const rows = await readLane(f.t)
    expect(rows.length).toBeGreaterThan(2)
    for (const row of rows) {
      for (const side of [row.a, row.b]) {
        expect(sorted(side)).toEqual(sorted(await referenceSide(f.t, side.id)))
      }
    }
  })

  it('reads the rich, custom and bare sides as written', async () => {
    const { entityContext } = await import('./context')
    const f = await setup()
    const rows = await readLane(f.t)
    const richRow = rows.find((r) => r.id === f.richPair)
    const customRow = rows.find((r) => r.id === f.customPair)
    if (!richRow || !customRow) throw new Error('fixture pairs not listed')
    const sideOf = (row: typeof richRow, id: string) => {
      const side = [row.a, row.b].find((s) => s.id === id)
      if (!side) throw new Error('fixture side not in its pair')
      return side
    }
    const richSide = sideOf(richRow, f.rich)
    const bareSide = sideOf(richRow, f.bare)
    const customSide = sideOf(customRow, f.custom)

    expect(sorted(richSide)).toEqual({
      id: f.rich,
      name: 'Riverbend Analytics Inc',
      kind: 'company',
      createdAt: richSide.createdAt,
      objectSlug: 'companies',
      objectSingular: 'Company',
      sourceClass: 'integration',
      sourceCapability: 'apollo',
      label: 'apollo',
      domains: ['riverbend.example', 'riverbend.io'],
      identityDomain: null,
      otherNames: ['riverbend labs'],
      mentionCount: 2,
      valueCount: richSide.valueCount,
      spaces: ['Harbour Lane', 'Quarry Lane'],
    })
    expect(sorted(bareSide)).toMatchObject({
      id: f.bare,
      name: 'Kestrel Works',
      sourceClass: 'manual',
      sourceCapability: null,
      label: 'manual',
      domains: [],
      identityDomain: null,
      otherNames: [],
      mentionCount: 0,
      spaces: [],
    })
    expect(customSide).toMatchObject({
      id: f.custom,
      objectSingular: 'Lane Vendor',
      domains: [],
      identityDomain: 'riverbend-supply.example',
      otherNames: [],
      mentionCount: 0,
      spaces: [],
    })
    // The single-record read answers the same object as the lane.
    expect(sorted(await entityContext(f.rich))).toEqual(sorted(richSide))
    expect(sorted(await entityContext(f.custom))).toEqual(sorted(customSide))
  })

  it('answers the same rows in the same order when read twice', async () => {
    const f = await setup()
    const first = await readLane(f.t)
    const second = await readLane(f.t)
    expect(second).toEqual(first)
  })
})
