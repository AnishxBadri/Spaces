import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { recordRelationsProgram } from '@spaces/core/writes/read/relations'
import type { Actor } from '@spaces/core/writes/attributes/values'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { setRelationProgram } from './relation-edit'

/**
 * A link or an unlink is one link on or off, decided at the server from the
 * stored value: two pages that read the same list never undo each other,
 * and two writes started together on one owner row both land.
 */

const ME: Actor = { type: 'user', id: FIXTURE_ACTOR.id }

async function aRecord(kind: 'company' | 'person', name: string) {
  const tag = randomUUID().slice(0, 8)
  const r = await resolveEntity(
    kind === 'company'
      ? {
          kind,
          name: `${name} ${tag}`,
          keys: { domain: `${name.toLowerCase()}-${tag}.example` },
          source: { class: 'manual' },
        }
      : { kind, name: `${name} ${tag}`, source: { class: 'manual' } },
  )
  return r.entityId
}

const linkOn = (recordId: string, slug: string, otherId: string) =>
  Effect.runPromise(
    setRelationProgram({
      recordId,
      slug,
      otherId,
      action: 'link',
      actor: ME,
    }),
  )

/** The ids a record's half holds, as the resolver reads them. */
async function holds(recordId: string, slug: string, derived: boolean) {
  return (
    (await Effect.runPromise(recordRelationsProgram(recordId)))
      .find((h) => h.slug === slug && h.derived === derived)
      ?.items.map((i) => i.id)
      .sort() ?? []
  )
}

describe('linking a record into a relationship', () => {
  it('keeps both links two stale pages add', async () => {
    const co = await aRecord('company', 'Bharat')
    const [selvam, kavya, arjun] = await Promise.all(
      ['Selvam', 'Kavya', 'Arjun'].map((n) => aRecord('person', n)),
    )
    await linkOn(co, 'team', selvam)
    // Both pages read Team as [Selvam]; neither re-reads before its write.
    expect(await holds(co, 'team', true)).toEqual([selvam])
    await linkOn(co, 'team', kavya)
    await linkOn(co, 'team', arjun)
    expect(await holds(co, 'team', true)).toEqual([selvam, kavya, arjun].sort())
  })

  it('lands both of two links started together on one owner row', async () => {
    for (let round = 0; round < 5; round++) {
      // A person's own `companies`: both writes lock that person.
      const person = await aRecord('person', 'Meera')
      const [a, b] = await Promise.all(
        ['Alpha', 'Beta'].map((n) => aRecord('company', n)),
      )
      await Effect.runPromise(
        Effect.all(
          [a, b].map((co) =>
            Effect.promise(() => linkOn(person, 'companies', co)),
          ),
          { concurrency: 'unbounded' },
        ),
      )
      expect(await holds(person, 'companies', false)).toEqual([a, b].sort())

      // Two companies' derived Team: both write the one person's
      // `companies`, so both lock that person, not their company.
      const other = await aRecord('person', 'Ravi')
      await Effect.runPromise(
        Effect.all(
          [a, b].map((co) => Effect.promise(() => linkOn(co, 'team', other))),
          { concurrency: 'unbounded' },
        ),
      )
      expect(await holds(other, 'companies', false)).toEqual([a, b].sort())
      for (const co of [a, b])
        expect(await holds(co, 'team', true)).toContain(other)
    }
  })
})
