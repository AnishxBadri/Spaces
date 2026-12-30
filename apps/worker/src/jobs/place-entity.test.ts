import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { eq, isNotNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  company,
  entity,
  objectDef,
  placementCheck,
  workspace,
} from '@spaces/db/schema'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { storeCredential } from '@spaces/core/writes/vault'
import { setAiRouteProgram } from '#web/lib/ai/route'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { createSpaceRow } from '#web/lib/server/shared'
import { JobPermanent } from '../run-job'
import { runPlaceEntity } from './place-entity'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * The job around the filing chain: its summary is the run's line, which the
 * press's status reads back and toasts. The chain itself is tested in
 * apps/web beside it.
 */

const USER = FIXTURE_ACTOR.id

const silent = new MockLanguageModelV4({
  provider: 'mock',
  modelId: 'mock-silent',
  doGenerate: () => Promise.reject(new Error('no call expected')),
})

async function aCompany(name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, createdBy: USER })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

beforeEach(async () => {
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoNothing()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('entity.place', () => {
  it('reports the run’s line as its summary', async () => {
    await storeCredential({
      scope: 'workspace',
      provider: 'anthropic',
      kind: 'llm',
      secret: 'sk-ant-test-place-job',
      meta: {},
      createdBy: USER,
    })
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'classify',
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
    const id = await aCompany('Nameonly Job')
    expect(
      await Effect.runPromise(
        runPlaceEntity({ entityId: id, userId: USER }, { model: silent }),
      ),
    ).toBe('Nothing to read yet')
  })

  it('is a no-op with no model routed to classify', async () => {
    const id = await aCompany('Unrouted Job')
    expect(
      await Effect.runPromise(
        runPlaceEntity({ entityId: id, userId: USER }, { model: silent }),
      ),
    ).toBe('No model is routed to classify; file it by hand')
  })

  it('fails, never completes, when the provider does not answer', async () => {
    await storeCredential({
      scope: 'workspace',
      provider: 'anthropic',
      kind: 'llm',
      secret: 'sk-ant-test-place-job-2',
      meta: {},
      createdBy: USER,
    })
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'classify',
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
    await createSpaceRow('Grid storage job', null, USER)
    const object = (
      await db
        .select({ id: objectDef.id })
        .from(objectDef)
        .where(eq(objectDef.slug, 'companies'))
    ).at(0)
    const row = (
      await db
        .insert(entity)
        .values({
          kind: 'company',
          canonicalName: 'Downco',
          createdBy: USER,
          objectId: object?.id ?? null,
        })
        .returning({ id: entity.id })
    ).at(0)
    if (!row) throw new Error('insert returned nothing')
    await db.insert(company).values({ entityId: row.id })
    await Effect.runPromise(
      setValuesEffect({
        entityId: row.id,
        patch: { description: 'Grid batteries' },
        actor: { type: 'user', id: USER },
      }),
    )
    const result = await Effect.runPromise(
      Effect.result(
        runPlaceEntity({ entityId: row.id, userId: USER }, { model: silent }),
      ),
    )
    expect(result._tag).toBe('Failure')
    if (result._tag === 'Failure')
      expect(result.failure).toBeInstanceOf(JobPermanent)
    expect(
      await db
        .select()
        .from(placementCheck)
        .where(eq(placementCheck.entityId, row.id)),
    ).toEqual([])
  })
})
