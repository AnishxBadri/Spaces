import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * `Remove from team` and its Undo, as the tab sends them: one link off and
 * on the company's derived `team` half through `setRelationProgram`, which
 * lands on the person's `companies`. Removing unlinks and keeps the person;
 * Undo links them again, and the tab's table reads both.
 */

async function actorId() {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const [row] = await db.select({ id: user.id }).from(user).limit(1)
  return row.id
}

describe('removing a row from a relationship tab', () => {
  it('unlinks without deleting, and Undo links again', async () => {
    const { Effect } = await import('effect')
    const { db } = await import('@spaces/db')
    const { company, entity, person } = await import('@spaces/db/schema')
    const { eq } = await import('drizzle-orm')
    const { setValues } = await import('@spaces/core/writes/attributes/values')
    const { recordRelationsProgram } =
      await import('@spaces/core/writes/read/relations')
    const { relationTableProgram } = await import('./relation-table')
    const { setRelationProgram } = await import('./relation-edit')

    const tag = randomUUID().slice(0, 8)
    const actor = { type: 'user' as const, id: await actorId() }
    const [co] = await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: `Bharat ${tag}` })
      .returning({ id: entity.id })
    await db.insert(company).values({ entityId: co.id })
    const people = await db
      .insert(entity)
      .values(
        ['Selvam', 'Kavya'].map((n) => ({
          kind: 'person' as const,
          canonicalName: `${n} ${tag}`,
        })),
      )
      .returning({ id: entity.id })
    await db.insert(person).values(people.map((p) => ({ entityId: p.id })))
    const [selvam, kavya] = people.map((p) => p.id)
    for (const id of [selvam, kavya])
      await setValues({ entityId: id, patch: { companies: [co.id] }, actor })

    const team = async () =>
      (await Effect.runPromise(recordRelationsProgram(co.id)))
        .find((h) => h.slug === 'team' && h.derived)
        ?.items.map((i) => i.id)
        .sort() ?? []
    const tab = async () =>
      (
        await Effect.runPromise(relationTableProgram(co.id, 'team', [], {}))
      ).rows
        .map((r) => r.id)
        .sort()
    const held = await team()
    expect(held).toEqual([selvam, kavya].sort())

    const edit = (action: 'link' | 'unlink') =>
      Effect.runPromise(
        setRelationProgram({
          recordId: co.id,
          slug: 'team',
          otherId: kavya,
          action,
          actor,
        }),
      )

    // Remove Kavya from Team.
    await edit('unlink')
    expect(await team()).toEqual([selvam])
    expect(await tab()).toEqual([selvam])
    const kept = await db
      .select({
        id: entity.id,
        merged: entity.mergedIntoId,
        archived: entity.archivedAt,
        values: entity.values,
      })
      .from(entity)
      .where(eq(entity.id, kavya))
    expect(kept).toHaveLength(1)
    expect(kept.at(0)?.merged).toBeNull()
    expect(kept.at(0)?.archived).toBeNull()
    expect(kept.at(0)?.values.companies ?? []).toEqual([])

    // Undo: the same write, linking her again.
    await edit('link')
    expect(await team()).toEqual([selvam, kavya].sort())
    expect(await tab()).toEqual([selvam, kavya].sort())
  })
})
