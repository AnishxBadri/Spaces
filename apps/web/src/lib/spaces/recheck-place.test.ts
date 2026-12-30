import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  company,
  credential,
  entity,
  entitySpace,
  objectDef,
  placementCheck,
  standingLine,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { mandate } from '@spaces/db/schema/workspace'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { setSpaceCriteriaProgram } from '@spaces/core/writes/entities/space'
import { storeCredential } from '@spaces/core/writes/vault'
import { createSpaceRow } from '#/lib/server/shared'
import { embedSourceProgram } from '#/lib/ai/embed-source'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import { setAiRouteProgram } from '#/lib/ai/route'
import {
  recheckOfferProgram,
  recheckSpaceProgram,
  recheckStatusOf,
} from '#/lib/ai/recheck-space'
import { listInboxProgram } from '#/lib/inbox/queue'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { placeCompanyProgram } from './place'
import { recheckCandidates, recheckDoneLine } from './recheck'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A criteria change re-places the app's own filings: the re-check run over
 * a space, end to end. The model is the AI SDK's mock answering from the
 * question it is handed, and the embedder a stand-in that puts a text on the
 * axis of its first topic word; the route, the reads, the filings writer,
 * the check, the run log and the cards are real.
 */

const me = FIXTURE_ACTOR.id
const ROUTED_MODEL = 'claude-haiku-4-5'

type Strength = 'does' | 'adjacent' | 'no'

/**
 * A classify model. A re-check question (`Where does … stand with …`) is
 * answered `recheck(asked)`; the filing chain's decision `decide(asked)` for
 * each numbered space; a walk level with the first id of `walk` among its
 * options.
 */
function model(opts: {
  recheck?: (asked: string) => Strength
  decide?: (asked: string) => ReadonlyArray<Strength>
  walk?: ReadonlyArray<string>
}) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-recheck',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      const answer = asked.includes(' stand with ')
        ? {
            pick: opts.recheck?.(asked) ?? 'no',
            confidence: 0.7,
            reason: 'From its description.',
          }
        : asked.includes('Where does')
          ? {
              answers: (opts.decide?.(asked) ?? []).map((pick, i) => ({
                n: i + 1,
                pick,
              })),
            }
          : {
              picks: (opts.walk ?? [])
                .filter((id) => asked.includes(id))
                .slice(0, 1)
                .map((id) => ({ pick: id, confidence: 0.9 })),
              reason: 'From its description.',
            }
      return Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify(answer) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 40,
            noCache: 40,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      })
    },
  })
}

/** The re-check's answer for the company its question names. */
const byCompany =
  (answers: Record<string, Strength>) =>
  (asked: string): Strength =>
    Object.entries(answers).find(([name]) =>
      asked.includes(`The company: ${name}`),
    )?.[1] ?? 'no'

const userParts = (m: MockLanguageModelV4) =>
  m.doGenerateCalls.map((c) =>
    JSON.stringify(c.prompt.filter((p) => p.role === 'user')),
  )

async function routeClassify() {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: 'sk-ant-test-recheck-place-0000',
    meta: {},
    createdBy: me,
  })
  await Effect.runPromise(
    setAiRouteProgram({
      lane: 'classify',
      sensitivity: 'normal',
      provider: 'anthropic',
      model: ROUTED_MODEL,
    }),
  )
}

async function aCompany(name: string, description: string) {
  const objectId = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)?.id
  if (objectId === undefined) throw new Error('no companies object')
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, createdBy: me, objectId })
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
  return { id: row.id, reembed: written.reembed }
}

async function aSpace(name: string, criteria: string) {
  const id = await createSpaceRow(name, null, me)
  await setCriteria(id, criteria)
  return id
}

const setCriteria = (spaceId: string, criteria: string) =>
  Effect.runPromise(setSpaceCriteriaProgram(me, { id: spaceId, criteria }))

const liveLine = async (spaceId: string) =>
  (
    await db
      .select({ id: standingLine.id })
      .from(standingLine)
      .where(
        and(eq(standingLine.spaceId, spaceId), isNull(standingLine.endedAt)),
      )
  ).at(0)?.id

const filingsIn = (spaceId: string) =>
  db.select().from(entitySpace).where(eq(entitySpace.spaceId, spaceId))

const cardsFor = (entityId: string) =>
  db
    .select({ kind: suggestion.kind, status: suggestion.status })
    .from(suggestion)
    .where(eq(suggestion.entityId, entityId))

const offer = (spaceId: string) =>
  Effect.runPromise(recheckOfferProgram(spaceId))

const press = (spaceId: string, m: MockLanguageModelV4) =>
  Effect.runPromise(recheckSpaceProgram({ spaceId, userId: me, model: m }))

/** The finish toast's line, read from the run the way the page reads it. */
async function doneLine(spaceId: string, runId: string | null) {
  const run = (
    await db
      .select()
      .from(aiRun)
      .where(eq(aiRun.id, runId ?? ''))
  ).at(0)
  if (!run) throw new Error('no run')
  const status = recheckStatusOf(
    [
      {
        state: 'completed',
        output: null,
        createdOn: new Date(run.startedAt.getTime() - 1),
      },
    ],
    run,
  )
  if (status.state !== 'done') throw new Error(`run ${status.state}`)
  expect(run.entityId).toBe(spaceId)
  return recheckDoneLine(status)
}

beforeEach(async () => {
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(mandate).where(isNotNull(mandate.id))
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('tightening the criteria', () => {
  it('takes out an app-placed company that no longer fits with no card, and questions a pin with one', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const batteries = await aSpace(
      `Batteries ${tag}`,
      'Batteries of any size, home or grid',
    )
    const home = await aCompany(`Homecell ${tag}`, 'Home battery packs')
    const grid = await aCompany(`Gridcell ${tag}`, 'Batteries for utilities')
    const pin = await aCompany(`Pinhouse ${tag}`, 'Installs home batteries')
    const before = await liveLine(batteries)
    await db.insert(entitySpace).values([
      {
        entityId: home.id,
        spaceId: batteries,
        source: 'ai',
        strength: 'does',
        reason: { ...(before === undefined ? {} : { lineId: before }) },
      },
      {
        entityId: grid.id,
        spaceId: batteries,
        source: 'ai',
        strength: 'does',
      },
      {
        entityId: pin.id,
        spaceId: batteries,
        source: 'manual',
        createdBy: me,
      },
    ])

    await setCriteria(batteries, 'Grid-scale batteries only, not home packs')
    expect((await offer(batteries)).count).toBe(3)
    const m = model({
      recheck: byCompany({
        [`Homecell ${tag}`]: 'no',
        [`Gridcell ${tag}`]: 'adjacent',
        [`Pinhouse ${tag}`]: 'no',
      }),
    })
    const result = await press(batteries, m)
    expect(result).toMatchObject({
      asked: 3,
      added: 0,
      removed: 1,
      proposed: 1,
      skipped: 0,
    })
    expect(m.doGenerateCalls).toHaveLength(3)

    // The app's own rows follow the answer at once; the pin stays as it was.
    const live = await liveLine(batteries)
    const rows = await filingsIn(batteries)
    expect(rows.map((r) => r.entityId).sort()).toEqual([grid.id, pin.id].sort())
    expect(rows.find((r) => r.entityId === grid.id)).toMatchObject({
      source: 'ai',
      createdBy: null,
      strength: 'adjacent',
      confidence: 0.7,
      reason: {
        lineId: live,
        passage: `attr:${grid.id}:description`,
        model: ROUTED_MODEL,
        batchId: result.runId,
      },
    })
    expect(rows.find((r) => r.entityId === pin.id)).toMatchObject({
      source: 'manual',
      createdBy: me,
    })

    // No card for the app's rows; one removal card for the pin.
    expect(await cardsFor(home.id)).toEqual([])
    expect(await cardsFor(grid.id)).toEqual([])
    expect(await cardsFor(pin.id)).toEqual([
      { kind: 'space_untag', status: 'open' },
    ])
    const inbox = await Effect.runPromise(listInboxProgram({ record: null }))
    const head = inbox.find(
      (r) => r.kind === 'space_answers' && r.space.id === batteries,
    )
    if (head?.kind !== 'space_answers') throw new Error('no head')
    expect(head.groups.map((g) => g.label)).toEqual(['May no longer belong'])
    expect(head.groups.at(0)?.entries.map((e) => e.record.id)).toEqual([pin.id])

    expect(await doneLine(batteries, result.runId)).toBe(
      'Re-check done · 0 added, 1 removed · 1 for you',
    )
  })

  it('a second press with nothing changed asks about nobody', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const batteries = await aSpace(`Cells ${tag}`, 'Any battery maker')
    const placed = await aCompany(`Stackcell ${tag}`, 'Grid battery stacks')
    const pin = await aCompany(`Keepcell ${tag}`, 'Home battery packs')
    await db.insert(entitySpace).values([
      { entityId: placed.id, spaceId: batteries, source: 'ai' },
      {
        entityId: pin.id,
        spaceId: batteries,
        source: 'manual',
        createdBy: me,
      },
    ])
    await setCriteria(batteries, 'Grid battery makers only')
    const first = model({
      recheck: byCompany({
        [`Stackcell ${tag}`]: 'does',
        [`Keepcell ${tag}`]: 'no',
      }),
    })
    const done = await press(batteries, first)
    expect(done).toMatchObject({ asked: 2, proposed: 1 })
    // The first press rewrote the app's row and questioned the pin.
    expect(
      (await filingsIn(batteries)).find((r) => r.entityId === placed.id),
    ).toMatchObject({
      strength: 'does',
      reason: expect.objectContaining({
        lineId: await liveLine(batteries),
        batchId: done.runId,
      }),
    })

    const second = model({ recheck: () => 'no' })
    expect(await press(batteries, second)).toMatchObject({
      runId: null,
      asked: 0,
    })
    expect(second.doGenerateCalls).toHaveLength(0)
    expect((await offer(batteries)).count).toBe(0)
    expect((await filingsIn(batteries)).map((r) => r.entityId).sort()).toEqual(
      [placed.id, pin.id].sort(),
    )
  })
})

describe('a company once turned down', () => {
  it('is placed with no card once its rejection no longer stands', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const wind = await aSpace(`Offshore ${tag}`, 'Offshore wind farms')
    const co = await aCompany(`Towerco ${tag}`, 'Builds offshore towers')
    // Turned down against criteria that have since changed.
    await db.insert(suggestion).values({
      entityId: co.id,
      kind: 'space_tag',
      payload: { spaceId: wind, label: `Offshore ${tag}` },
      proposedByType: 'system',
      status: 'rejected',
      decidedBy: me,
      decidedAt: sql`now() - interval '1 day'`,
      createdAt: sql`now() - interval '1 day'`,
    })
    expect((await offer(wind)).count).toBe(1)
    const m = model({ recheck: byCompany({ [`Towerco ${tag}`]: 'does' }) })
    expect(await press(wind, m)).toMatchObject({
      asked: 1,
      added: 1,
      proposed: 0,
    })
    expect(await filingsIn(wind)).toEqual([
      expect.objectContaining({
        entityId: co.id,
        source: 'ai',
        createdBy: null,
        strength: 'does',
      }),
    ])
    expect((await cardsFor(co.id)).filter((c) => c.status === 'open')).toEqual(
      [],
    )
  })
})

describe('the check', () => {
  it('follows the re-check, so the filing chain asks nothing after it', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const storage = await aSpace(`Storage ${tag}`, 'Batteries of any size')
    const co = await aCompany(`Homepack ${tag}`, 'Home battery packs')
    const chain = model({ walk: [storage], decide: () => ['does'] })
    expect(
      (
        await Effect.runPromise(
          placeCompanyProgram({ companyId: co.id, memberId: me, model: chain }),
        )
      ).status,
    ).toBe('placed')

    await setCriteria(storage, 'Grid-scale batteries, not home packs')
    expect(await press(storage, model({ recheck: () => 'no' }))).toMatchObject({
      asked: 1,
      removed: 1,
    })
    expect(await filingsIn(storage)).toEqual([])
    expect(
      (
        await db
          .select({ outcome: placementCheck.outcome })
          .from(placementCheck)
          .where(eq(placementCheck.entityId, co.id))
      ).at(0),
    ).toEqual({ outcome: 'no_match' })

    // Only this space's criteria changed and the re-check answered it.
    const after = model({ walk: [storage], decide: () => ['does'] })
    expect(
      (
        await Effect.runPromise(
          placeCompanyProgram({ companyId: co.id, memberId: me, model: after }),
        )
      ).status,
    ).toBe('unchanged')
    expect(after.doGenerateCalls).toHaveLength(0)
  })
  /** The company placed by the filing chain, its walk picking `walk`. */
  async function placedByChain(companyId: string, walk: Array<string>) {
    const chain = model({ walk, decide: () => ['does'] })
    expect(
      (
        await Effect.runPromise(
          placeCompanyProgram({ companyId, memberId: me, model: chain }),
        )
      ).status,
    ).toBe('placed')
  }

  const checkOf = async (companyId: string) =>
    (
      await db
        .select()
        .from(placementCheck)
        .where(eq(placementCheck.entityId, companyId))
    ).at(0)

  /** Whether the filing chain asks the model again, run after the re-check. */
  async function chainAsks(companyId: string, walk: Array<string>) {
    const after = model({ walk, decide: () => ['does'] })
    const status = (
      await Effect.runPromise(
        placeCompanyProgram({ companyId, memberId: me, model: after }),
      )
    ).status
    return { status, calls: after.doGenerateCalls.length }
  }

  it('leaves the criteria hash null when the company’s material changed too', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const storage = await aSpace(`Packs ${tag}`, 'Batteries of any size')
    const co = await aCompany(`Shiftpack ${tag}`, 'Home battery packs')
    await placedByChain(co.id, [storage])
    await Effect.runPromise(
      setValuesEffect({
        entityId: co.id,
        patch: { description: 'Grid battery packs for utilities' },
        actor: { type: 'user', id: me },
      }),
    )
    await setCriteria(storage, 'Grid-scale batteries only')
    expect(
      await press(storage, model({ recheck: () => 'does' })),
    ).toMatchObject({ asked: 1 })
    expect(await checkOf(co.id)).toMatchObject({
      outcome: 'placed',
      criteriaHash: null,
    })
    const again = await chainAsks(co.id, [storage])
    expect(again.status).not.toBe('unchanged')
    expect(again.calls).toBeGreaterThan(0)
  })

  it('leaves the criteria hash null when another space’s criteria changed too', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const storage = await aSpace(`Racks ${tag}`, 'Batteries of any size')
    const other = await aSpace(`Solar ${tag}`, 'Solar panel makers')
    const co = await aCompany(`Rackcell ${tag}`, 'Home battery racks')
    await placedByChain(co.id, [storage])
    await setCriteria(other, 'Solar panels and inverters')
    await setCriteria(storage, 'Grid-scale batteries only')
    expect(
      await press(storage, model({ recheck: () => 'does' })),
    ).toMatchObject({ asked: 1 })
    expect(await checkOf(co.id)).toMatchObject({ criteriaHash: null })
    expect((await chainAsks(co.id, [storage])).calls).toBeGreaterThan(0)
  })

  it('leaves the criteria hash null when the app placed the company below the space', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const energy = await aSpace(`Energy ${tag}`, 'Makes or stores energy')
    const grid = await createSpaceRow(`Grid ${tag}`, energy, me)
    await setCriteria(grid, 'Grid batteries')
    const co = await aCompany(`Belowcell ${tag}`, 'Grid battery stacks')
    await placedByChain(co.id, [energy, grid])
    expect((await filingsIn(grid)).map((r) => r.entityId)).toEqual([co.id])
    // The app's row in the parent too, written as a placement.
    await db
      .insert(entitySpace)
      .values({ entityId: co.id, spaceId: energy, source: 'ai' })
    await setCriteria(energy, 'Stores energy, not makes it')
    expect(await press(energy, model({ recheck: () => 'does' }))).toMatchObject(
      { asked: 1 },
    )
    expect(await checkOf(co.id)).toMatchObject({
      outcome: 'placed',
      criteriaHash: null,
    })
    expect((await chainAsks(co.id, [energy, grid])).calls).toBeGreaterThan(0)
  })

  it('writes nothing over a check the filing chain made after the re-check read', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const cells = await aSpace(`Laterun ${tag}`, 'Any battery maker')
    const co = await aCompany(`Latecell ${tag}`, 'Home battery packs')
    await db
      .insert(entitySpace)
      .values({ entityId: co.id, spaceId: cells, source: 'ai' })
    // A filing chain run whose read is later than any this press makes.
    await db.insert(placementCheck).values({
      entityId: co.id,
      outcome: 'placed',
      materialHash: 'newer-material',
      criteriaHash: 'newer-criteria',
      checkedAt: sql`now() + interval '1 hour'`,
    })
    const before = await checkOf(co.id)
    await setCriteria(cells, 'Grid battery makers only')
    expect(await press(cells, model({ recheck: () => 'no' }))).toMatchObject({
      asked: 1,
      removed: 0,
    })
    expect((await filingsIn(cells)).map((r) => r.entityId)).toEqual([co.id])
    expect(await checkOf(co.id)).toEqual(before)
  })
})

// ---------- with an embedding model ----------

const TOPICS = ['turbine', 'payment', 'kelp'] as const

/** Each text on its first topic's axis, leaning a little on a far one. */
const standIn = new MockEmbeddingModelV4({
  provider: 'mock',
  modelId: 'stand-in',
  maxEmbeddingsPerCall: 2048,
  doEmbed: async ({ values }) => ({
    embeddings: values.map((v) => {
      const lower = v.toLowerCase()
      const topic = TOPICS.findIndex((t) => lower.includes(t))
      const out = Array.from({ length: PIN_DIMS }, () => 0)
      out[topic === -1 ? 700 : topic] = 1
      out[600] = 0.3
      return out
    }),
    usage: { tokens: values.length },
    warnings: [],
  }),
})

async function pinStandIn() {
  await Effect.runPromise(
    saveEmbeddingKeyProgram(me, {
      provider: 'openai',
      key: 'sk-embed-test-recheck',
    }),
  )
  await Effect.runPromise(
    pinEmbeddingProgram({
      provider: 'openai',
      model: 'text-embedding-3-small',
    }),
  )
}

/** A company whose description is embedded by the stand-in. */
async function embedded(name: string, description: string) {
  const c = await aCompany(name, description)
  for (const s of c.reembed)
    await Effect.runPromise(embedSourceProgram({ ...s, model: standIn }))
  return c.id
}

const fingerprint = (spaceId: string) =>
  Effect.runPromise(
    embedSourceProgram({ ...spaceSource(spaceId), model: standIn }),
  )

describe('loosening the criteria', () => {
  it('places a nearby company that was not in the space, and asks nobody the second time', async () => {
    await routeClassify()
    await pinStandIn()
    const tag = randomUUID().slice(0, 6)
    const wind = await aSpace(
      `Wind turbines ${tag}`,
      'Turbine makers selling whole machines',
    )
    // Five spaces nearer the card company than Wind, so Wind is off its
    // shortlist and it is no neighbour of Wind's.
    const pay: Array<string> = []
    for (const n of [1, 2, 3, 4, 5])
      pay.push(await aSpace(`Payments ${String(n)} ${tag}`, 'Payment rails'))
    for (const id of [wind, ...pay]) await fingerprint(id)
    const blades = await embedded(`Bladeco ${tag}`, 'Builds turbine blades')
    const cards = await embedded(`Cardco ${tag}`, 'Card payment terminals')

    await setCriteria(wind, 'Anything in wind turbines, blades and parts too')
    await fingerprint(wind)
    expect((await offer(wind)).count).toBe(1)

    const m = model({ recheck: byCompany({ [`Bladeco ${tag}`]: 'does' }) })
    const result = await press(wind, m)
    expect(result).toMatchObject({
      asked: 1,
      added: 1,
      removed: 0,
      proposed: 0,
    })
    expect(userParts(m)).toHaveLength(1)
    expect(userParts(m).at(0)).toContain(`The company: Bladeco ${tag}`)
    expect(await filingsIn(wind)).toEqual([
      expect.objectContaining({
        entityId: blades,
        source: 'ai',
        createdBy: null,
        strength: 'does',
        reason: expect.objectContaining({
          lineId: await liveLine(wind),
          passage: `attr:${blades}:description`,
        }),
      }),
    ])
    expect(await cardsFor(blades)).toEqual([])
    expect(await cardsFor(cards)).toEqual([])
    expect(await doneLine(wind, result.runId)).toBe(
      'Re-check done · 1 added, 0 removed',
    )

    const again = model({ recheck: () => 'no' })
    expect(await press(wind, again)).toMatchObject({ runId: null, asked: 0 })
    expect(again.doGenerateCalls).toHaveLength(0)
    expect((await offer(wind)).count).toBe(0)
  })
  it('keeps its near window when a press files some: a second press asks nobody', async () => {
    await routeClassify()
    await pinStandIn()
    const tag = randomUUID().slice(0, 6)
    const kelp = await aSpace(`Kelp farms ${tag}`, 'Kelp growers at sea')
    await fingerprint(kelp)
    // Three neighbours at one distance: the window of two is the two lowest
    // ids, and the third sits just past it.
    const ids = [
      await embedded(`Kelpone ${tag}`, 'Grows kelp offshore'),
      await embedded(`Kelptwo ${tag}`, 'Grows kelp offshore'),
      await embedded(`Kelpthree ${tag}`, 'Grows kelp offshore'),
    ]
    const window = [...ids].sort().slice(0, 2)
    await setCriteria(kelp, 'Kelp growers and processors')
    await fingerprint(kelp)
    const seam = { nearMax: 2 }
    expect(
      (await Effect.runPromise(recheckOfferProgram(kelp, seam))).count,
    ).toBe(2)

    const first = await Effect.runPromise(
      recheckSpaceProgram({
        spaceId: kelp,
        userId: me,
        model: model({ recheck: () => 'does' }),
        ...seam,
      }),
    )
    expect(first).toMatchObject({ asked: 2, added: 2 })
    expect((await filingsIn(kelp)).map((r) => r.entityId).sort()).toEqual(
      window,
    )

    const again = model({ recheck: () => 'does' })
    expect(
      await Effect.runPromise(
        recheckSpaceProgram({
          spaceId: kelp,
          userId: me,
          model: again,
          ...seam,
        }),
      ),
    ).toMatchObject({ runId: null, asked: 0 })
    expect(again.doGenerateCalls).toHaveLength(0)
    expect(
      (await Effect.runPromise(recheckOfferProgram(kelp, seam))).count,
    ).toBe(0)
  })
})

describe('a change under the run', () => {
  it('a criteria change mid-run writes nothing and leaves every company in the count', async () => {
    await routeClassify()
    const tag = randomUUID().slice(0, 6)
    const cells = await aSpace(`Midcells ${tag}`, 'Any battery maker')
    const one = await aCompany(`Midone ${tag}`, 'Grid battery stacks')
    const two = await aCompany(`Midtwo ${tag}`, 'Home battery packs')
    await db.insert(entitySpace).values([
      { entityId: one.id, spaceId: cells, source: 'ai', strength: 'does' },
      { entityId: two.id, spaceId: cells, source: 'ai', strength: 'does' },
    ])
    await setCriteria(cells, 'Grid battery makers only')
    const inner = model({ recheck: () => 'no' })
    let changed = false
    // The first question's answer lands after someone saved new criteria.
    const m = new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'mock-recheck',
      doGenerate: async (options) => {
        if (!changed) {
          changed = true
          await setCriteria(cells, 'Grid battery makers, at utility scale')
        }
        return inner.doGenerate(options)
      },
    })
    const result = await press(cells, m)
    expect(result).toMatchObject({ asked: 0, removed: 0, stopped: null })
    // The second company was not asked: its read saw the new line.
    expect(m.doGenerateCalls).toHaveLength(1)
    expect((await filingsIn(cells)).map((r) => r.entityId).sort()).toEqual(
      [one.id, two.id].sort(),
    )
    const run = (
      await db
        .select()
        .from(aiRun)
        .where(eq(aiRun.id, result.runId ?? ''))
    ).at(0)
    expect(run?.steps).toEqual([])
    expect((await offer(cells)).count).toBe(2)
  })
})

describe('who a press asks and what the toast says', () => {
  const line = {
    id: 'line-2',
    createdAt: new Date('2026-06-02T00:00:00Z'),
    endedAt: null,
  }

  it('asks the turned-down, then the near, then the filed, each once, and no neighbour without criteria', () => {
    expect(
      recheckCandidates({
        proposals: [
          {
            entityId: 'down',
            status: 'rejected',
            decidedAt: new Date('2026-06-01T00:00:00Z'),
          },
        ],
        removals: [],
        lines: [line],
        carried: new Set(['filed']),
        filed: ['filed'],
        near: ['near', 'down', 'filed', 'near'],
        runs: [],
      }),
    ).toEqual([
      { entityId: 'down', question: 'now' },
      { entityId: 'near', question: 'near' },
      { entityId: 'filed', question: 'still' },
    ])
    // A space with no live criteria has nothing a neighbour could meet.
    expect(
      recheckCandidates({
        proposals: [],
        removals: [],
        lines: [{ ...line, endedAt: new Date('2026-06-03T00:00:00Z') }],
        carried: new Set(),
        filed: [],
        near: ['near'],
        runs: [],
      }),
    ).toEqual([])
  })

  it('names a card for a person only when the run left one', () => {
    expect(
      recheckDoneLine({ added: 2, removed: 1, proposed: 0, skipped: 0 }),
    ).toBe('Re-check done · 2 added, 1 removed')
    expect(
      recheckDoneLine({ added: 0, removed: 0, proposed: 1, skipped: 2 }),
    ).toBe(
      'Re-check done · 0 added, 0 removed · 1 for you · 2 sensitive skipped',
    )
  })
})
