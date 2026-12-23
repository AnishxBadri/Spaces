import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * Renaming keeps the old name, so it still reaches the record from Cmd-K:
 * the rename writes a `name` alias through the same insert-if-absent check
 * `resolveEntity` uses, for every object-model kind the server fn serves.
 *
 * The server fn itself needs a session, so these drive the program the fn
 * is a wrapper around (`renameRecordProgram`) and the query
 * `searchEntities` is a wrapper around (`entitySearchRows`).
 */

const actorId = async () => {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const [actor] = await db.select({ id: user.id }).from(user).limit(1)
  return actor.id
}

const nameAliases = async (entityId: string) => {
  const { db } = await import('@spaces/db')
  const { entityAlias } = await import('@spaces/db/schema')
  const { and, eq } = await import('drizzle-orm')
  const rows = await db
    .select({
      valueNorm: entityAlias.valueNorm,
      value: entityAlias.value,
      sourceClass: entityAlias.sourceClass,
      sourceRef: entityAlias.sourceRef,
    })
    .from(entityAlias)
    .where(
      and(eq(entityAlias.entityId, entityId), eq(entityAlias.kind, 'name')),
    )
  return rows
}

describe('renaming a record', () => {
  it('keeps a company findable by the name it used to have', async () => {
    const { renameRecordProgram } =
      await import('@spaces/core/writes/entities/rename')
    const { resolveEntity } =
      await import('@spaces/core/writes/entities/resolve')
    const { entitySearchRows } =
      await import('@spaces/core/writes/read/entity-search')
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { Effect } = await import('effect')
    const tag = randomUUID().slice(0, 8)
    const actor = await actorId()

    const co = await resolveEntity({
      kind: 'company',
      name: `Oldname ${tag}`,
      source: { class: 'manual' },
      createdBy: actor,
    })
    await Effect.runPromise(
      renameRecordProgram(actor, {
        id: co.entityId,
        name: `Newname ${tag}`,
      }),
    )

    const { db } = await import('@spaces/db')
    const { entity } = await import('@spaces/db/schema')
    const { eq } = await import('drizzle-orm')
    const [row] = await db
      .select({ name: entity.canonicalName })
      .from(entity)
      .where(eq(entity.id, co.entityId))
    expect(row.name).toBe(`Newname ${tag}`)

    // Both names are held: the birth alias was never replaced or deleted.
    const aliases = await nameAliases(co.entityId)
    expect(aliases.map((a) => a.valueNorm).sort()).toEqual(
      [normalizeName(`Oldname ${tag}`), normalizeName(`Newname ${tag}`)].sort(),
    )

    // Cmd-K: the old name still reaches the record.
    const hits = await entitySearchRows(actor, { q: `oldname ${tag}` })
    expect(hits.map((h) => h.id)).toContain(co.entityId)
    // …and so does the new one.
    const fresh = await entitySearchRows(actor, { q: `Newname ${tag}` })
    expect(fresh.map((h) => h.id)).toContain(co.entityId)
  })

  it('records the alias for a custom record too, as manual provenance', async () => {
    const { renameRecordProgram } =
      await import('@spaces/core/writes/entities/rename')
    const { createObjectProgram, createRecordProgram } =
      await import('@spaces/core/writes/attributes/object-registry')
    const { entitySearchRows } =
      await import('@spaces/core/writes/read/entity-search')
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { Effect } = await import('effect')
    const tag = randomUUID().slice(0, 8)
    const actor = await actorId()

    const fund = await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: actor,
      }),
    )
    const rec = await Effect.runPromise(
      createRecordProgram({
        objectId: fund.id,
        name: `Fund I ${tag}`,
        actor: { type: 'user', id: actor },
        source: 'manual',
      }),
    )

    await Effect.runPromise(
      renameRecordProgram(actor, { id: rec.id, name: `Fund II ${tag}` }),
    )

    // A custom record is born holding its name alias, so the
    // rename's insert-if-absent on the outgoing name is a no-op and the
    // record ends up with exactly two rows, not three.
    const aliases = await nameAliases(rec.id)
    expect(aliases.map((a) => a.valueNorm).sort()).toEqual(
      [normalizeName(`Fund I ${tag}`), normalizeName(`Fund II ${tag}`)].sort(),
    )
    // Same stamp the at-create alias carries — no new provenance class.
    for (const a of aliases) {
      expect(a.sourceClass).toBe('manual')
      expect(a.sourceRef).toBe(null)
    }

    // …and the birth name still reaches the record after the rename.
    const hits = await entitySearchRows(actor, { q: `Fund I ${tag}` })
    expect(hits.map((h) => h.id)).toContain(rec.id)
  })

  it('is insert-if-absent: renaming back adds no duplicate row', async () => {
    const { renameRecordProgram } =
      await import('@spaces/core/writes/entities/rename')
    const { resolveEntity } =
      await import('@spaces/core/writes/entities/resolve')
    const { Effect } = await import('effect')
    const tag = randomUUID().slice(0, 8)
    const actor = await actorId()

    const co = await resolveEntity({
      kind: 'company',
      name: `Round ${tag}`,
      source: { class: 'manual' },
      createdBy: actor,
    })
    for (const name of [
      `Trip ${tag}`,
      `Round ${tag}`,
      `Trip ${tag}`,
      `ROUND ${tag}`,
    ]) {
      await Effect.runPromise(
        renameRecordProgram(actor, { id: co.entityId, name }),
      )
    }
    const aliases = await nameAliases(co.entityId)
    expect(aliases).toHaveLength(2)
  })
})

describe('a rename from the head', () => {
  // The head of a company, a person and a deal sends `updateRecord` a
  // name, which runs exactly this program: the old name stays as an alias
  // and the activity log gains one `renamed` row.
  it.each(['company', 'person', 'deal'] as const)(
    '%s: writes the alias and the activity row',
    async (kind) => {
      const { renameRecordProgram } =
        await import('@spaces/core/writes/entities/rename')
      const { resolveEntity } =
        await import('@spaces/core/writes/entities/resolve')
      const { objectIdForKindAsync } =
        await import('@spaces/core/writes/attributes/objects')
      const { normalizeName } = await import('@spaces/sdk/identity')
      const { Effect } = await import('effect')
      const { db } = await import('@spaces/db')
      const { entity } = await import('@spaces/db/schema')
      const { activity } = await import('@spaces/db/schema/activity')
      const { and, eq } = await import('drizzle-orm')
      const tag = randomUUID().slice(0, 8)
      const actor = await actorId()
      const before = `Head ${tag} Before`
      const after = `Head ${tag} After`

      const id =
        kind === 'deal'
          ? (
              await db
                .insert(entity)
                .values({
                  kind: 'deal',
                  objectId: await objectIdForKindAsync('deal'),
                  canonicalName: before,
                  createdBy: actor,
                })
                .returning({ id: entity.id })
            )[0].id
          : (
              await resolveEntity({
                kind,
                name: before,
                source: { class: 'manual' },
                createdBy: actor,
              })
            ).entityId

      await Effect.runPromise(renameRecordProgram(actor, { id, name: after }))

      const row = (
        await db
          .select({ name: entity.canonicalName })
          .from(entity)
          .where(eq(entity.id, id))
      ).at(0)
      expect(row?.name).toBe(after)
      const aliases = await nameAliases(id)
      expect(aliases.map((a) => a.valueNorm).sort()).toEqual(
        [normalizeName(before), normalizeName(after)].sort(),
      )
      const logged = await db
        .select({ actorId: activity.actorId })
        .from(activity)
        .where(
          and(eq(activity.subjectEntityId, id), eq(activity.verb, 'renamed')),
        )
      expect(logged).toEqual([{ actorId: actor }])
    },
  )
})

describe('the dedupe card — "Also seen as"', () => {
  it('never lists the record’s own current name', async () => {
    const { entityContext } = await import('../inbox/context')
    const { resolveEntity } =
      await import('@spaces/core/writes/entities/resolve')
    const { renameRecordProgram } =
      await import('@spaces/core/writes/entities/rename')
    const { normalizeName } = await import('@spaces/sdk/identity')
    const { Effect } = await import('effect')
    const tag = randomUUID().slice(0, 8)
    const actor = await actorId()

    // The legal suffix is what the old lowercase comparison missed:
    // `normalizeName` strips it, so "acme inc" never equalled "acme".
    const co = await resolveEntity({
      kind: 'company',
      name: `Acme ${tag} Inc`,
      source: { class: 'manual' },
      createdBy: actor,
    })
    const born = await entityContext(co.entityId)
    expect(born.otherNames).toEqual([])

    await Effect.runPromise(
      renameRecordProgram(actor, {
        id: co.entityId,
        name: `Acme ${tag} Works`,
      }),
    )
    const renamed = await entityContext(co.entityId)
    expect(renamed.otherNames).not.toContain(normalizeName(renamed.name))
    expect(renamed.otherNames).toEqual([normalizeName(`Acme ${tag} Inc`)])
  })
})
