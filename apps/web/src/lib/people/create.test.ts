import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { enqueued } from '#/test/queue-stub'
import { afterValuesWrite } from '#/lib/records/after-values-write'
import { drainEvents } from '#/lib/events/emit'
import { setRelationProgram } from '#/lib/records/relation-edit'
import { createPersonProgram } from './create'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))
// The real steps, watched: what each route hands them is the proof the
// queue alone cannot give when a link owes nothing.
vi.mock('#/lib/records/after-values-write', async (importOriginal) => {
  const real = await importOriginal<{
    afterValuesWrite: typeof afterValuesWrite
  }>()
  return { afterValuesWrite: vi.fn(real.afterValuesWrite) }
})

/**
 * A person created with a company picked runs the steps that follow a link
 * made afterwards through `setRelation`: the same embed work queued and the
 * same events sent.
 */

beforeEach(() => {
  enqueued.length = 0
  vi.mocked(afterValuesWrite).mockClear()
})

async function aCompany() {
  const tag = randomUUID().slice(0, 8)
  const r = await resolveEntity({
    kind: 'company',
    name: `Kestrel ${tag}`,
    keys: { domain: `kestrel-${tag}.example` },
    source: { class: 'manual' },
  })
  // The fixture's own birth event goes out here, so neither route's drain
  // sends it.
  await drainEvents()
  enqueued.length = 0
  return r.entityId
}

/** What one route queued and handed the steps, its person's id made neutral. */
function seen(personId: string) {
  const neutral = (x: unknown): unknown =>
    JSON.parse(JSON.stringify(x).replaceAll(personId, '<person>'))
  return {
    queued: neutral(enqueued),
    handed: vi
      .mocked(afterValuesWrite)
      .mock.calls.map(([result]) =>
        neutral({ reembed: result.reembed, placeAfter: result.placeAfter }),
      ),
  }
}

describe('creating a person with a company picked', () => {
  it('runs the steps a link made through setRelation runs', async () => {
    const companyId = await aCompany()
    const created = await Effect.runPromise(
      createPersonProgram({ name: 'Ines Duarte', companyId }, FIXTURE_ACTOR.id),
    )
    const atCreate = seen(created.entityId)

    enqueued.length = 0
    vi.mocked(afterValuesWrite).mockClear()
    // The same link the other way: born alone, then linked from the rail,
    // as the `setRelation` server fn runs it.
    const alone = await Effect.runPromise(
      createPersonProgram({ name: 'Tomas Reyes' }, FIXTURE_ACTOR.id),
    )
    const result = await Effect.runPromise(
      setRelationProgram({
        recordId: alone.entityId,
        slug: 'companies',
        otherId: companyId,
        action: 'link',
        actor: { type: 'user', id: FIXTURE_ACTOR.id },
      }),
    )
    if (result) await Effect.runPromise(afterValuesWrite(result))
    const afterwards = seen(alone.entityId)

    expect(atCreate.handed).toHaveLength(1)
    expect(atCreate).toEqual(afterwards)
  })
})
