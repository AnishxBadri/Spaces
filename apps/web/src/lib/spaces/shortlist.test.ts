import { Effect, Exit } from 'effect'
import { MockEmbeddingModelV4 } from 'ai/test'
import { count, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { aiUsage, chunk, company, entity, workspace } from '@spaces/db/schema'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import {
  archiveSpaceProgram,
  setSpaceCriteriaProgram,
} from '@spaces/core/writes/entities/space'
import {
  markPlacementWrong,
  placeByApp,
} from '@spaces/core/writes/filings/write'
import { createSpaceRow } from '#/lib/server/shared'
import { embedSourceProgram } from '#/lib/ai/embed-source'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import {
  NoEmbedding,
  shortlistSpacesProgram,
  shortlistStatement,
} from './shortlist'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * The shortlist over stored chunks, with a stand-in embedder: a text lands
 * on the axis of the first topic word it holds, so "nearest" is decided by
 * the fixture's words, not by a model. Both sides are written through the
 * real embed job: the company's description through the one write path,
 * each space's fingerprint through its `space` source.
 */

const me = FIXTURE_ACTOR.id
const MODEL = 'text-embedding-3-small'

const TOPICS = ['turbine', 'payment', 'antibody'] as const

function toward(axis: number, lean?: { axis: number; by: number }) {
  const v = Array.from({ length: PIN_DIMS }, () => 0)
  v[axis] = 1
  if (lean) v[lean.axis] = lean.by
  return v
}

/** Each text on its first topic's axis, leaning a little on a far one. */
const standIn = new MockEmbeddingModelV4({
  provider: 'mock',
  modelId: 'stand-in',
  maxEmbeddingsPerCall: 2048,
  doEmbed: async ({ values }) => ({
    embeddings: values.map((v) => {
      const lower = v.toLowerCase()
      const topic = TOPICS.findIndex((t) => lower.includes(t))
      return toward(topic === -1 ? 700 : topic, { axis: 600, by: 0.3 })
    }),
    usage: { tokens: values.length },
    warnings: [],
  }),
})

async function pinModel() {
  await Effect.runPromise(
    saveEmbeddingKeyProgram(me, {
      provider: 'openai',
      key: 'sk-embed-test-0000',
    }),
  )
  await Effect.runPromise(
    pinEmbeddingProgram({ provider: 'openai', model: MODEL }),
  )
}

async function aCompany(name: string, description: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, createdBy: me })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  const written = await Effect.runPromise(
    setValuesEffect({
      entityId: row.id,
      patch: { description },
      actor: { type: 'user', id: me },
    }),
  )
  for (const s of written.reembed)
    await Effect.runPromise(embedSourceProgram({ ...s, model: standIn }))
  return row.id
}

async function aSpace(name: string, criteria: string) {
  const id = await createSpaceRow(name, null, me)
  await Effect.runPromise(setSpaceCriteriaProgram(me, { id, criteria }))
  await Effect.runPromise(
    embedSourceProgram({ ...spaceSource(id), model: standIn }),
  )
  return id
}

const shortlist = (entityId: string, limit = 5) =>
  Effect.runPromise(shortlistSpacesProgram(entityId, { limit }))

async function rowsOf(table: typeof chunk | typeof aiUsage) {
  return (await db.select({ n: count() }).from(table)).at(0)?.n ?? 0
}

beforeEach(async () => {
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
})

describe('with no embedding model', () => {
  it('answers NoEmbedding and writes nothing', async () => {
    const co = await aCompany('Acme Wind', 'Builds offshore turbines')
    const chunks = await rowsOf(chunk)
    const usage = await rowsOf(aiUsage)

    const exit = await Effect.runPromiseExit(
      shortlistSpacesProgram(co, { limit: 5 }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const reason = exit.cause.reasons.find((r) => r._tag === 'Fail')
      expect(reason?._tag === 'Fail' ? reason.error : null).toBeInstanceOf(
        NoEmbedding,
      )
    }
    expect(await rowsOf(chunk)).toBe(chunks)
    expect(await rowsOf(aiUsage)).toBe(usage)
  })
})

describe('with a pinned model', () => {
  beforeEach(pinModel)

  it('ranks first the space whose criteria the company description matches, with its score and passage', async () => {
    const fintech = await aSpace('Fintech', 'Card payment rails for lenders')
    const wind = await aSpace('Wind', 'Makes wind turbines, not resellers')
    const bio = await aSpace('Bio', 'Antibody discovery platforms')
    const co = await aCompany('Acme Wind', 'Builds offshore turbines')

    const list = await shortlist(co)

    expect(list.map((s) => s.spaceId).at(0)).toBe(wind)
    expect(list.map((s) => s.spaceId).sort()).toEqual(
      [fintech, wind, bio].sort(),
    )
    expect(list.at(0)).toMatchObject({
      name: 'Wind',
      passage: `attr:${co}:description`,
    })
    expect(list.at(0)?.score).toBeCloseTo(1, 5)
    for (const s of list.slice(1))
      expect(s.score).toBeLessThan(list.at(0)?.score ?? 0)
    // Limit is honoured.
    expect(await shortlist(co, 1)).toHaveLength(1)
  })

  it('leaves out a space with a standing refusal, and an archived space', async () => {
    const wind = await aSpace('Wind', 'Makes wind turbines')
    const other = await aSpace('Offshore', 'Turbine installers at sea')
    const fintech = await aSpace('Fintech', 'Card payment rails')
    const co = await aCompany('Acme Wind', 'Builds offshore turbines')

    await db.transaction(async (tx) => {
      await placeByApp(tx, {
        entityId: co,
        spaceId: wind,
        strength: 'does',
        reason: { model: 'stand-in' },
        reasonExampleId: null,
        confidence: null,
      })
      await markPlacementWrong(tx, { entityId: co, spaceId: wind, actorId: me })
    })
    expect((await shortlist(co)).map((s) => s.spaceId)).not.toContain(wind)

    expect((await shortlist(co)).map((s) => s.spaceId)).toContain(other)
    await Effect.runPromise(archiveSpaceProgram(me, other))
    const after = (await shortlist(co)).map((s) => s.spaceId)
    expect(after).not.toContain(other)
    expect(after).not.toContain(wind)
    expect(after).toContain(fintech)
  })

  it('compares only the pinned model’s vectors, as search does', async () => {
    const wind = await aSpace('Wind', 'Makes wind turbines')
    const co = await aCompany('Acme Wind', 'Builds offshore turbines')
    expect((await shortlist(co)).map((s) => s.spaceId)).toContain(wind)
    // A sensitive space's slot embeds on another model: never compared.
    await db
      .update(chunk)
      .set({ embeddingModel: 'nomic-embed-text' })
      .where(eq(chunk.entityId, wind))
    expect((await shortlist(co)).map((s) => s.spaceId)).not.toContain(wind)
  })

  it('walks the HNSW index for the space lookup (EXPLAIN)', async () => {
    const co = await aCompany('Acme Wind', 'Builds offshore turbines')
    // A few hundred space chunks so the plan is not decided by an empty
    // table; seq scans are off for the EXPLAIN's own transaction, as the
    // semantic lane's plan test does, since the question is whether the
    // shape lets the index serve the lookup.
    const filler = await createSpaceRow('Filler', null, me)
    await db.insert(chunk).values(
      Array.from({ length: 300 }, (_, i) => ({
        entityId: filler,
        sourceKind: 'space' as const,
        sourceKey: '',
        idx: i,
        text: `filler ${i}`,
        embedding: toward(10 + (i % 500)),
        embeddingModel: MODEL,
      })),
    )
    await db.execute(sql`analyze chunk`)

    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`)
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain ${shortlistStatement(co, MODEL)}`,
      )
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n')
    })

    // The index walks in distance order from each company chunk's vector;
    // the space filter rides the walk and the model filter sits above it.
    expect(plan).toMatch(/Index Scan using chunk_embedding_hnsw_idx on chunk s/)
    expect(plan).toMatch(/Order By: \(embedding <=> m(?:_\d+)?\.embedding\)/)
    expect(plan).toMatch(/Filter: \(n\.embedding_model = /)
  })
})
