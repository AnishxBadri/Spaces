import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'

/**
 * Integration tests against this worker's test database, truncated and
 * reseeded before the file was imported — no cleanup here.
 * The fixture names carry no run tag on purpose: the threshold cases are
 * pinned to a measured pg_trgm score, and a hex tag would move it. Isolation
 * comes from the object each record belongs to, which the sweep respects.
 */

const pair = (x: string, y: string) => (x < y ? [x, y] : [y, x])

async function actorId(): Promise<string> {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const [row] = await db.select({ id: user.id }).from(user).limit(1)
  expect(row).toBeTruthy()
  return row.id
}

/** The measured score, straight from the extension the sweep queries. */
async function similarity(a: string, b: string): Promise<number> {
  const { db } = await import('@spaces/db')
  const { sql } = await import('drizzle-orm')
  const rows = await db.execute<{ s: number }>(
    sql`select similarity(${a}, ${b}) as s`,
  )
  return Number(rows.rows[0].s)
}

async function candidatesFor(id: string) {
  const { db } = await import('@spaces/db')
  const { duplicateCandidate } = await import('@spaces/db/schema')
  const { eq, or } = await import('drizzle-orm')
  return db
    .select()
    .from(duplicateCandidate)
    .where(
      or(
        eq(duplicateCandidate.entityA, id),
        eq(duplicateCandidate.entityB, id),
      ),
    )
}

async function newObject(singular: string, plural: string, createdBy: string) {
  const { Effect } = await import('effect')
  const { createObjectProgram } = await import('../attributes/object-registry')
  return Effect.runPromise(createObjectProgram({ singular, plural, createdBy }))
}

async function newRecord(objectId: string, name: string, userId: string) {
  const { Effect } = await import('effect')
  const { createRecordProgram } = await import('../attributes/object-registry')
  return Effect.runPromise(
    createRecordProgram({
      objectId,
      name,
      actor: { type: 'user', id: userId },
      source: 'manual',
    }),
  )
}

describe('createRecordProgram birth alias', () => {
  it('writes a non-identity name alias, stamped as a manual birth', async () => {
    const { db } = await import('@spaces/db')
    const { entityAlias } = await import('@spaces/db/schema')
    const { eq } = await import('drizzle-orm')
    const { normalizeName } = await import('@spaces/sdk/identity')

    const me = await actorId()
    const tag = randomUUID().slice(0, 8)
    const obj = await newObject(`Vehicle ${tag}`, `Vehicles ${tag}`, me)
    const rec = await newRecord(obj.id, `Growth Vehicle ${tag}`, me)

    const aliases = await db
      .select()
      .from(entityAlias)
      .where(eq(entityAlias.entityId, rec.id))
    expect(aliases.length).toBe(1)
    const [alias] = aliases
    expect(alias.kind).toBe('name')
    expect(alias.value).toBe(`Growth Vehicle ${tag}`)
    expect(alias.valueNorm).toBe(normalizeName(`Growth Vehicle ${tag}`))
    // Non-identity: a custom object's identity keys are opt-in and unbuilt,
    // so this alias must never weld two records together.
    expect(alias.isIdentity).toBe(false)
    // Stamped exactly as resolveEntity stamps a manual birth alias.
    expect(alias.sourceClass).toBe('manual')
    expect(alias.sourceRef).toBe(null)
  })

  it('is one transaction with the entity row: the alias fails, the record is not born', async () => {
    const { db } = await import('@spaces/db')
    const { entity } = await import('@spaces/db/schema')
    const { eq, sql } = await import('drizzle-orm')

    const me = await actorId()
    const tag = randomUUID().slice(0, 8)
    const obj = await newObject(`Tripwire ${tag}`, `Tripwires ${tag}`, me)
    const name = `Tripwire Record ${tag}`

    // A trigger that refuses exactly this record's alias. If the alias were
    // written after the entity insert committed, the entity row would
    // survive the refusal — which is the bug this criterion is about.
    await db.execute(
      sql.raw(`create function spa60_refuse_alias() returns trigger as $$
        begin
          if new.kind = 'name' then raise exception 'spa60 tripwire'; end if;
          return new;
        end $$ language plpgsql`),
    )
    await db.execute(
      sql.raw(`create trigger spa60_tripwire before insert on entity_alias
        for each row execute function spa60_refuse_alias()`),
    )
    try {
      // The tagged error carries an empty `message` and the pg error in
      // `cause`, so inspect the whole failure rather than its message.
      const failure = await newRecord(obj.id, name, me).then(
        () => null,
        (err: unknown) => inspect(err, { depth: 8 }),
      )
      expect(failure).toMatch(/spa60 tripwire/)
      const orphans = await db
        .select({ id: entity.id })
        .from(entity)
        .where(eq(entity.canonicalName, name))
      expect(orphans.length).toBe(0)
    } finally {
      await db.execute(
        sql.raw(`drop trigger if exists spa60_tripwire on entity_alias`),
      )
      await db.execute(sql.raw(`drop function if exists spa60_refuse_alias()`))
    }
  })
})

describe('sweepNameSimilarity', () => {
  it('pins the 0.5 threshold against two measured pg_trgm scores', async () => {
    const me = await actorId()
    const tag = randomUUID().slice(0, 8)
    const funds = await newObject(`Fund ${tag}`, `Funds ${tag}`, me)

    // Above: 0.71 → exactly one open candidate, reason `name_similarity`.
    expect(
      await similarity('accel partners', 'accel partners india'),
    ).toBeCloseTo(0.71, 2)
    const accel = await newRecord(funds.id, 'Accel Partners', me)
    const accelIndia = await newRecord(funds.id, 'Accel Partners India', me)

    const [a, b] = pair(accel.id, accelIndia.id)
    const above = (await candidatesFor(accel.id)).filter(
      (c) => c.entityA === a && c.entityB === b,
    )
    expect(above.length).toBe(1)
    expect(above[0].status).toBe('open')
    expect(Number(above[0].score)).toBeCloseTo(0.71, 2)
    expect(above[0].reason.name_similarity).toBe('accel partners india')

    // Below: 0.40 → nothing. Note it clears pg_trgm's own `%` default of
    // 0.3, so what refuses it is SIMILARITY_THRESHOLD and nothing else.
    expect(await similarity('accel', 'accel partners')).toBeCloseTo(0.4, 2)
    const bare = await newRecord(funds.id, 'Accel', me)
    expect(await candidatesFor(bare.id)).toEqual([])
  })

  it('scopes by object: two objects and a company never pair, byte-identical names included', async () => {
    const me = await actorId()
    const tag = randomUUID().slice(0, 8)
    const funds = await newObject(`Seed Fund ${tag}`, `Seed Funds ${tag}`, me)
    const vendors = await newObject(`Vendor ${tag}`, `Vendors ${tag}`, me)

    const name = `Northwind Capital ${tag}`
    const fund = await newRecord(funds.id, name, me)
    const vendor = await newRecord(vendors.id, name, me)

    // Same kind (`custom`), same bytes, different object — and a sweep that
    // scoped by kind would have paired them.
    const [fa, fb] = pair(fund.id, vendor.id)
    expect(
      (await candidatesFor(fund.id)).filter(
        (c) => c.entityA === fa && c.entityB === fb,
      ),
    ).toEqual([])

    // A company by the same name is a different object again.
    const { resolveEntity } = await import('./resolve')
    const co = await resolveEntity({
      kind: 'company',
      name,
      source: { class: 'manual' },
    })
    expect(await candidatesFor(co.entityId)).toEqual([])
    expect(await candidatesFor(fund.id)).toEqual([])
    expect(await candidatesFor(vendor.id)).toEqual([])
  })

  it('refuses to suggest a pair merge would throw on — a renamed deal sweeps to nothing', async () => {
    const { Effect } = await import('effect')
    const { db } = await import('@spaces/db')
    const { entity } = await import('@spaces/db/schema')
    const { renameRecordProgram } = await import('./rename')
    const { sweepNameSimilarity } = await import('./sweep')
    const { objectIdForKindAsync } = await import('../attributes/objects')
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { MERGEABLE } = await import('./merge')

    const me = await actorId()
    const tag = randomUUID().slice(0, 8)
    const dealObjectId = await objectIdForKindAsync('deal')
    const born = async (name: string) => {
      const [row] = await db
        .insert(entity)
        .values({ kind: 'deal', objectId: dealObjectId, canonicalName: name })
        .returning({ id: entity.id })
      return row.id
    }
    const first = await born(`Hyperion Round ${tag}`)
    const second = await born(`Hyperion Round ${tag} placeholder`)

    // Renaming gives a deal name aliases, so the sweep can see it; only
    // MERGEABLE keeps it out.
    const firstName = `Hyperion Series A ${tag}`
    const secondName = `Hyperion Series A ${tag} Extension`
    await Effect.runPromise(
      renameRecordProgram(me, { id: first, name: firstName }),
    )
    await Effect.runPromise(
      renameRecordProgram(me, { id: second, name: secondName }),
    )

    // The pair is over threshold: what stops it is MERGEABLE, not the score.
    expect(MERGEABLE.has('deal')).toBe(false)
    expect(
      await similarity(normalizeName(firstName), normalizeName(secondName)),
    ).toBeGreaterThanOrEqual(0.5)

    const result = await sweepNameSimilarity(second, normalizeName(secondName))
    expect(result.suggested).toBe(0)
    expect(await candidatesFor(second)).toEqual([])
    expect(await candidatesFor(first)).toEqual([])
  })
})

describe('similarNames ranks the best matches', () => {
  // Every padded name is the base plus one word cut from a run of distinct
  // letters, so a longer word adds new trigrams and scores strictly lower:
  // an arbitrary ten cannot equal the top ten by luck. The run starts at `d`
  // because `ab` is a legal suffix `normalizeName` strips, which would make a
  // padded name exact.
  const letters = 'defghijklmnopqrstuvwxyzabc'
  const padded = (base: string, k: number) => `${base} ${letters.slice(0, k)}`

  async function companyScope() {
    const { entity } = await import('@spaces/db/schema')
    const { eq } = await import('drizzle-orm')
    const { objectIdForKindAsync } = await import('../attributes/objects')
    const objectId = await objectIdForKindAsync('company')
    return { objectId, scope: eq(entity.objectId, objectId) }
  }

  async function company(name: string): Promise<string> {
    const { resolveEntity } = await import('./resolve')
    const res = await resolveEntity({
      kind: 'company',
      name,
      source: { class: 'manual' },
    })
    expect(res.action).toBe('created')
    return res.entityId
  }

  async function addNameAlias(entityId: string, name: string) {
    const { db } = await import('@spaces/db')
    const { entityAlias } = await import('@spaces/db/schema')
    const { normalizeName } = await import('@spaces/sdk/identity')
    await db.insert(entityAlias).values({
      entityId,
      kind: 'name',
      value: name,
      valueNorm: normalizeName(name),
    })
  }

  /**
   * The simple reference: every qualifying name alias, no `%`, no limit,
   * folded per record to its best score, sorted score desc then id.
   */
  async function reference(
    nameNorm: string,
    objectId: string,
    threshold: number,
  ) {
    const { db } = await import('@spaces/db')
    const { sql } = await import('drizzle-orm')
    const rows = await db.execute<{ other_id: string; score: number }>(sql`
      select a.entity_id as other_id,
             max(similarity(a.value_norm, ${nameNorm})) as score
      from entity_alias a
      join entity e on e.id = a.entity_id
      where a.kind = 'name'
        and e.object_id = ${objectId}
        and similarity(a.value_norm, ${nameNorm}) >= ${threshold}
      group by a.entity_id
      order by score desc, a.entity_id asc`)
    return rows.rows.map((r) => ({
      otherId: r.other_id,
      score: Number(r.score),
    }))
  }

  const asNumbers = (rows: Array<{ otherId: string; score: number }>) =>
    rows.map((r) => ({ otherId: r.otherId, score: Number(r.score) }))

  it('returns the exact name first, then the top ten per record, the same every call', async () => {
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { similarNames } = await import('./sweep')
    const { objectId, scope } = await companyScope()

    const base = 'Zephyrine Orchard Meridian Quillon'
    const nameNorm = normalizeName(base)
    // Worst first, so insertion order is the reverse of rank.
    const ids = new Map<number, string>()
    for (let k = 25; k >= 1; k--) ids.set(k, await company(padded(base, k)))
    const exact = await company(base)
    // One record with two name aliases that both rank inside the top ten: an
    // ungrouped query would return it twice. The second alias (truncated last
    // word) scores between the 2- and 3-letter pads, a score no other record
    // holds, and the record must take one place, at that better score.
    const twice = ids.get(3) ?? ''
    const second = 'Zephyrine Orchard Meridian Quillo'
    await addNameAlias(twice, second)

    const options = { excludeId: null, threshold: 0.4 }
    const got = asNumbers(await similarNames(nameNorm, scope, options))
    const ref = await reference(nameNorm, objectId, options.threshold)

    // The fixture is wide enough to need a choice, and mostly distinct.
    expect(ref.length).toBeGreaterThan(20)
    expect(new Set(ref.map((r) => r.score)).size).toBeGreaterThan(20)
    expect(ref.filter((r) => r.score === 1).length).toBe(1)
    // Both of `twice`'s aliases clear the tenth-best record's score, and its
    // better score is unique among records.
    const cut = ref.at(9)?.score ?? 1
    const own = await similarity(normalizeName(padded(base, 3)), nameNorm)
    const better = await similarity(normalizeName(second), nameNorm)
    expect(own).toBeGreaterThan(cut)
    expect(better).toBeGreaterThan(own)
    expect(ref.filter((r) => r.score === better).length).toBe(1)

    expect(got.at(0)).toEqual({ otherId: exact, score: 1 })
    expect(got).toEqual(ref.slice(0, 10))
    expect(new Set(got.map((r) => r.otherId)).size).toBe(got.length)
    expect(got.filter((r) => r.otherId === twice)).toEqual([
      { otherId: twice, score: better },
    ])

    const again = asNumbers(await similarNames(nameNorm, scope, options))
    expect(again).toEqual(got)
  })

  // About ninety records are born, each swept against the rest: seconds of
  // real writes, past the default limit when every suite runs at once.
  it('creating a company with more than ten similar names suggests the best one', async () => {
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { objectId } = await companyScope()

    const base = 'Calloway Thistledown Brimvale Ostrander'
    // One record with a two-letter pad, then four families of three-or-more
    // letter pads cut from the alphabet at different offsets: about ninety
    // rivals, so a sweep that kept an arbitrary ten would rarely keep the best.
    // The best is born last, so insertion order does not favour it.
    for (let k = 24; k >= 3; k--)
      for (const offset of [0, 6, 12, 18]) {
        const word = (letters + letters).slice(offset, offset + k)
        await company(`${base} ${word}`)
      }
    const best = await company(padded(base, 2))

    const ref = await reference(normalizeName(base), objectId, 0.5)
    expect(ref.length).toBeGreaterThan(80)
    expect(ref.at(0)?.otherId).toBe(best)
    expect(ref.at(1)?.score).toBeLessThan(ref.at(0)?.score ?? 0)

    const created = await company(base)
    const [a, b] = pair(created, best)
    const hit = (await candidatesFor(created)).filter(
      (c) => c.entityA === a && c.entityB === b,
    )
    expect(hit.length).toBe(1)
    expect(Number(hit[0].score)).toBeCloseTo(ref.at(0)?.score ?? 0, 5)
  }, 20_000)
})

/**
 * A pair suggested while one side is being merged waits for the merge and
 * lands on the survivor: an open pair naming a merged record is a question
 * Review can never answer.
 */
describe('suggestDuplicate: a side merged meanwhile', () => {
  it('follows the redirect the merge commits', async () => {
    const { resolveEntity } = await import('./resolve')
    const { suggestDuplicate } = await import('./sweep')
    const { db } = await import('@spaces/db')
    const { duplicateCandidate, entity } = await import('@spaces/db/schema')
    const { eq, or, sql } = await import('drizzle-orm')

    const make = async (word: string) =>
      (
        await resolveEntity({
          kind: 'company',
          name: `${word} ${randomUUID().slice(0, 8)}`,
          source: { class: 'manual' },
        })
      ).entityId
    const n = await make('Quillbrook')
    const x = await make('Zentropa')
    const y = await make('Harrowgate')

    // T stands in for a merge of X into Y: it holds X's row as the merge
    // does and commits the redirect only on release.
    let locked!: () => void
    const isLocked = new Promise<void>((r) => (locked = r))
    let release!: () => void
    const released = new Promise<void>((r) => (release = r))
    const t = db.transaction(async (tx) => {
      await tx
        .select({ id: entity.id })
        .from(entity)
        .where(eq(entity.id, x))
        .for('update')
      await tx.update(entity).set({ mergedIntoId: y }).where(eq(entity.id, x))
      locked()
      await released
    })
    await isLocked

    let settled = false
    const write = suggestDuplicate(n, x, 0.9, { name_similarity: 'q' })
    void write.then(
      () => (settled = true),
      () => (settled = true),
    )
    let waiting = 0
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set from a callback while the loop awaits
    for (let i = 0; i < 20_000 && waiting === 0 && !settled; i++) {
      const rows = await db
        .execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
        )
        .then((r) => r.rows)
      waiting = rows.at(0)?.n ?? 0
    }
    expect(waiting).toBeGreaterThanOrEqual(1)
    release()
    await t
    await write

    const pairs = await db
      .select({ a: duplicateCandidate.entityA, b: duplicateCandidate.entityB })
      .from(duplicateCandidate)
      .where(
        or(
          eq(duplicateCandidate.entityA, n),
          eq(duplicateCandidate.entityB, n),
        ),
      )
    expect(pairs).toEqual([n < y ? { a: n, b: y } : { a: y, b: n }])
  })
})
