import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'

/**
 * What a company's Team picker lists before a word is typed: the people on
 * the company's interactions who are not on the team, latest interaction
 * first, then the most recently added people, eight in all.
 *
 * Imports are dynamic like the rest of the DB-coupled suite: `@spaces/db`
 * builds its pool from `DATABASE_URL` at import time and the test setup
 * rewrites it per file.
 */

const day = (n: number) => new Date(Date.UTC(2026, 0, n))
// Later than any seeded person, so the recent half is this file's people.
const added = (n: number) => new Date(Date.now() + n * 60_000)

async function aRecord(
  kind: 'company' | 'person',
  name: string,
  createdAt: Date,
  archivedAt: Date | null = null,
): Promise<string> {
  const { db } = await import('@spaces/db')
  const { company, entity, person } = await import('@spaces/db/schema')
  const [ent] = await db
    .insert(entity)
    .values({ kind, canonicalName: name, createdAt, archivedAt })
    .returning({ id: entity.id })
  if (kind === 'company') await db.insert(company).values({ entityId: ent.id })
  else await db.insert(person).values({ entityId: ent.id })
  return ent.id
}

async function anInteraction(occurredAt: Date, attendeeIds: Array<string>) {
  const { db } = await import('@spaces/db')
  const { interaction, interactionEntity } = await import('@spaces/db/schema')
  const [row] = await db
    .insert(interaction)
    .values({ kind: 'meeting', sourceClass: 'manual', occurredAt })
    .returning({ id: interaction.id })
  await db
    .insert(interactionEntity)
    .values(
      attendeeIds.map((entityId) => ({ interactionId: row.id, entityId })),
    )
}

describe('likelyRecordsProgram', () => {
  it("lists a company's interaction people off the team, then recent people, eight in all", async () => {
    const { likelyRecordsProgram, LIKELY_RECORDS } =
      await import('./likely-records')
    const acme = await aRecord('company', 'Acme', added(0))
    const onTeam = await aRecord('person', 'On Team', added(1))
    const met = await aRecord('person', 'Met Earlier', added(30))
    const metLast = await aRecord('person', 'Met Last', added(2))
    const recent = []
    for (let i = 1; i <= 7; i++)
      recent.push(await aRecord('person', `Recent ${i}`, added(10 + i)))
    await aRecord('person', 'Archived', added(40), new Date())

    await anInteraction(day(5), [acme, met, onTeam])
    await anInteraction(day(9), [acme, metLast])
    // An interaction without the company names no one.
    await anInteraction(day(12), [recent[0]])

    const rows = await Effect.runPromise(
      likelyRecordsProgram({
        recordId: acme,
        kind: 'person',
        linked: [onTeam],
      }),
    )

    expect(rows).toHaveLength(LIKELY_RECORDS)
    expect(rows.map((r) => r.name)).toEqual([
      'Met Last',
      'Met Earlier',
      'Recent 7',
      'Recent 6',
      'Recent 5',
      'Recent 4',
      'Recent 3',
      'Recent 2',
    ])
  })
})
