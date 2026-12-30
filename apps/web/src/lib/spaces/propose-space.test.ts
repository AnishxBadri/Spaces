import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  chunk,
  company,
  credential,
  entity,
  entitySpace,
  objectDef,
  placementCheck,
  space,
  standingLine,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { QUEUES } from '@spaces/core/queue/names'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { proposeSpaceWith } from '@spaces/core/writes/suggestions/propose'
import { storeCredential } from '@spaces/core/writes/vault'
import { enqueued } from '#/test/queue-stub'
import {
  acceptProgram,
  rejectProgram,
  suggestionMessage,
} from '#/lib/ai/propose'
import { embedSourceProgram } from '#/lib/ai/embed-source'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import { setAiRouteProgram } from '#/lib/ai/route'
import { setAiCapsProgram } from '#/lib/ai/caps'
import { Forbidden } from '#/lib/server/shared'
import { spaceMapProgram } from '#/lib/mcp/tools-read'
import { ADMIN_ACCEPTS_SPACE, ADMIN_DECIDES_SPACE } from '#/lib/inbox/new-space'
import { fitsNowhereProgram } from './fits-nowhere'
import { placeCompanyProgram } from './place'
import { acceptSpaceProposalProgram } from './accept-space'
import { groupCompanies, proposeSpacesProgram } from './propose-space'
import { PROPOSE_SPACE_CHAIN_NAME, readDraft } from './propose-space-chain'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const session: { current: { id: string; role: string } | null } = {
  current: null,
}

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => new Request('http://localhost/review'),
}))

vi.mock('#/lib/auth', () => ({
  auth: {
    api: {
      getSession: async () =>
        session.current ? { user: session.current } : null,
    },
  },
}))

/**
 * Fits nowhere and a proposed space: the list, the job that drafts one
 * space per group of companies on the writing lane, and the admin's accept.
 * The writing model is the AI SDK's mock; the embedder is a stand-in that
 * puts a text on the axis of the first topic word it holds, so which
 * companies group is decided by the fixture's words. The route, the chain's
 * run, the rows and the filings are real.
 */

const me = FIXTURE_ACTOR.id
const ADMIN = {
  id: 'propose-admin',
  name: 'Ada Admin',
  email: 'ada-admin@spaces.test',
  emailVerified: true,
  role: 'admin',
}
const MEMBER = {
  id: 'propose-member',
  name: 'Mo Member',
  email: 'mo-member@spaces.test',
  emailVerified: true,
  role: 'member',
}

/** A writing model drafting the space its answer names; never past the limit. */
function writer(draft: { name: string; criteria: string }) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-writer',
    doGenerate: () =>
      Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify(draft) }],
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
      }),
  })
}

const DRAFT = {
  name: 'Tidal power',
  criteria: 'Companies that turn tides and waves into electricity.',
}

const TOPICS = ['turbine', 'payment', 'antibody'] as const

function toward(axis: number) {
  const v = Array.from({ length: PIN_DIMS }, () => 0)
  v[axis] = 1
  v[600] = 0.3
  return v
}

const standIn = new MockEmbeddingModelV4({
  provider: 'mock',
  modelId: 'stand-in',
  maxEmbeddingsPerCall: 2048,
  doEmbed: async ({ values }) => ({
    embeddings: values.map((v) => {
      const lower = v.toLowerCase()
      const topic = TOPICS.findIndex((t) => lower.includes(t))
      return toward(topic === -1 ? 700 : topic)
    }),
    usage: { tokens: values.length },
    warnings: [],
  }),
})

async function pinModel() {
  await Effect.runPromise(
    saveEmbeddingKeyProgram(me, { provider: 'openai', key: 'sk-embed-0000' }),
  )
  await Effect.runPromise(
    pinEmbeddingProgram({
      provider: 'openai',
      model: 'text-embedding-3-small',
    }),
  )
}

async function route(lane: 'classify' | 'synthesize') {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: `sk-ant-test-propose-${lane}`,
    meta: {},
    createdBy: me,
  })
  await Effect.runPromise(
    setAiRouteProgram({
      lane,
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )
}

async function companiesObject() {
  const row = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!row) throw new Error('no companies object')
  return row.id
}

/** A company, its description embedded by the stand-in when given. */
async function aCompany(name: string, description?: string) {
  const row = (
    await db
      .insert(entity)
      .values({
        kind: 'company',
        canonicalName: name,
        createdBy: me,
        objectId: await companiesObject(),
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  if (description !== undefined) {
    const written = await Effect.runPromise(
      setValuesEffect({
        entityId: row.id,
        patch: { description },
        actor: { type: 'user', id: me },
      }),
    )
    for (const s of written.reembed)
      await Effect.runPromise(embedSourceProgram({ ...s, model: standIn }))
  }
  return row.id
}

/** The filing chain's verdict, as its act step records it. */
const checked = (
  entityId: string,
  outcome: 'no_match' | 'no_material' | 'placed',
) => db.insert(placementCheck).values({ entityId, outcome })

/** A company the filing chain read and matched to no space. */
async function nowhere(name: string, description?: string) {
  const id = await aCompany(name, description)
  await checked(id, 'no_match')
  return id
}

const proposals = () =>
  db.select().from(suggestion).where(eq(suggestion.kind, 'space_propose'))

const propose = (model: MockLanguageModelV4, memberId = me) =>
  Effect.runPromise(proposeSpacesProgram({ memberId, model }))

/** A card proposed for `companies` straight through the proposer. */
async function aCard(companies: ReadonlyArray<{ id: string; name: string }>) {
  const row = await proposeSpaceWith(db, {
    payload: {
      ...DRAFT,
      parent: null,
      companies: companies.map((c) => ({ entityId: c.id, name: c.name })),
    },
    proposedBy: { type: 'system' },
  })
  if (row.outcome !== 'proposed') throw new Error('expected a card')
  return row.row.id
}

const tag = () => randomUUID().slice(0, 6)

beforeAll(async () => {
  await db.insert(user).values([ADMIN, MEMBER]).onConflictDoNothing()
})

beforeEach(async () => {
  enqueued.length = 0
  session.current = null
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(suggestion).where(eq(suggestion.kind, 'space_propose'))
  await db.delete(placementCheck).where(isNotNull(placementCheck.entityId))
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('fits nowhere', () => {
  it('lists a company read and matched to none, never an unfiled or a filed one', async () => {
    const lost = await nowhere(`Lost ${tag()}`)
    const unread = await aCompany(`Unread ${tag()}`)
    await checked(unread, 'no_material')
    const filed = await nowhere(`Filed ${tag()}`)
    const anySpace = (await db.select({ id: space.entityId }).from(space)).at(0)
    if (!anySpace) throw new Error('expected a starter space')
    await db
      .insert(entitySpace)
      .values({ entityId: filed, spaceId: anySpace.id, createdBy: me })

    const list = await Effect.runPromise(fitsNowhereProgram())
    expect(list.count).toBe(1)
    expect(list.companies.map((c) => c.id)).toEqual([lost])
  })

  it('ends list_spaces with the count, and says nothing at zero', async () => {
    const map = () =>
      Effect.runPromise(
        spaceMapProgram({ under: undefined, depth: 2, budget: 4000 }),
      )
    expect((await map()).outline).not.toMatch(/fit no space/)
    await nowhere(`One ${tag()}`)
    await nowhere(`Two ${tag()}`)
    expect((await map()).outline.split('\n').at(-1)).toBe(
      '2 companies fit no space',
    )
  })
})

describe('the proposal', () => {
  it('is sent after a placement run finds a company fits no space', async () => {
    await route('classify')
    await route('synthesize')
    const co = await aCompany(`Wavecrest ${tag()}`, 'Wave energy buoys')
    // Every walk level answered with no pick: nothing is a candidate.
    const classify = new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'mock-placer',
      doGenerate: () =>
        Promise.resolve({
          content: [
            { type: 'text', text: JSON.stringify({ picks: [], reason: '' }) },
          ],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: {
              total: 1,
              noCache: 1,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        }),
    })
    const result = await Effect.runPromise(
      placeCompanyProgram({ companyId: co, memberId: me, model: classify }),
    )
    expect(result.status).toBe('no_match')
    expect(enqueued.filter((e) => e.name === QUEUES.proposeSpaces)).toEqual([
      {
        name: QUEUES.proposeSpaces,
        data: { userId: me },
        options: { singletonKey: 'fits-nowhere' },
      },
    ])
  })

  it('drafts one card for a company that matches nothing, and a second run adds none', async () => {
    await route('synthesize')
    const name = `Tidewright ${tag()}`
    const co = await nowhere(name, 'Tidal turbines for estuaries')
    const model = writer(DRAFT)

    const first = await propose(model)
    expect(first).toMatchObject({ status: 'done', proposed: 1 })
    const rows = await proposals()
    expect(rows).toHaveLength(1)
    expect(rows.at(0)).toMatchObject({
      entityId: null,
      status: 'open',
      proposedByType: 'user',
      proposedById: me,
      payload: {
        name: DRAFT.name,
        criteria: DRAFT.criteria,
        parent: null,
        companies: [{ entityId: co, name }],
      },
    })
    // The draft read the company's own material on the writing lane.
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(JSON.stringify(model.doGenerateCalls.at(0)?.prompt)).toContain(
      'Tidal turbines for estuaries',
    )

    const second = await propose(model)
    expect(second).toMatchObject({ proposed: 0, held: 1 })
    expect(await proposals()).toHaveLength(1)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('keeps one parked run under the cap, superseding the one before', async () => {
    await route('synthesize')
    await nowhere(`Capped ${tag()}`, 'Tidal kites')
    const parked = () =>
      db
        .select({ id: aiRun.id })
        .from(aiRun)
        .where(
          and(
            eq(aiRun.task, PROPOSE_SPACE_CHAIN_NAME),
            eq(aiRun.status, 'parked'),
          ),
        )
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: 1, perRunTokens: null }),
    )
    try {
      expect(await propose(writer(DRAFT))).toMatchObject({ status: 'parked' })
      const first = await parked()
      expect(first).toHaveLength(1)
      expect(await propose(writer(DRAFT))).toMatchObject({ status: 'parked' })
      const now = await parked()
      expect(now).toHaveLength(1)
      expect(now).not.toEqual(first)
      const superseded = (
        await db
          .select({ status: aiRun.status, error: aiRun.error })
          .from(aiRun)
          .where(eq(aiRun.id, first.at(0)?.id ?? ''))
      ).at(0)
      expect(superseded).toEqual({
        status: 'failed',
        error: 'Superseded by a newer proposal run',
      })
    } finally {
      await Effect.runPromise(
        setAiCapsProgram({ dailyTokens: null, perRunTokens: null }),
      )
    }
  })

  it('proposes nothing with no model routed to writing', async () => {
    await nowhere(`Unrouted ${tag()}`)
    const model = writer(DRAFT)
    expect(await propose(model)).toMatchObject({ status: 'unrouted' })
    expect(await proposals()).toHaveLength(0)
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('makes no card from criteria past 280 characters', () => {
    expect(
      readDraft(JSON.stringify({ name: 'X', criteria: 'y'.repeat(281) })),
    ).toEqual({ refused: 'The model drafted criteria past 280 characters' })
    expect(
      readDraft('```json\n{"name": " Tidal ", "criteria": "Tides."}\n```'),
    ).toEqual({ name: 'Tidal', criteria: 'Tides.' })
  })

  it('proposes a dismissed group of two again once it has grown to three', async () => {
    await route('synthesize')
    await pinModel()
    const a = await nowhere(`Turbo A ${tag()}`, 'Small turbine maker')
    const b = await nowhere(`Turbo B ${tag()}`, 'Turbine blades')
    // A company of another topic is its own group, and its own card.
    const pay = await nowhere(`Payco ${tag()}`, 'Payment rails')
    const model = writer(DRAFT)

    expect(await propose(model)).toMatchObject({ proposed: 2 })
    const two = (await proposals()).find((r) =>
      JSON.stringify(r.payload).includes(a),
    )
    if (!two) throw new Error('expected the turbine card')
    expect(
      JSON.stringify(two.payload).includes(b) &&
        !JSON.stringify(two.payload).includes(pay),
    ).toBe(true)
    await Effect.runPromise(
      rejectProgram(two.id, { type: 'user', id: ADMIN.id }),
    )

    // Dismissed, and not grown: held back.
    expect(await propose(model)).toMatchObject({ proposed: 0 })
    expect(await proposals()).toHaveLength(2)

    const c = await nowhere(`Turbo C ${tag()}`, 'Turbine gearboxes')
    expect(await propose(model)).toMatchObject({ proposed: 1 })
    const open = (await proposals()).filter(
      (r) => r.status === 'open' && JSON.stringify(r.payload).includes(c),
    )
    expect(open).toHaveLength(1)
    const ids = JSON.stringify(open.at(0)?.payload)
    for (const id of [a, b, c]) expect(ids).toContain(id)
  })

  it('groups by linked fingerprints, most central first, ties by id', () => {
    const pairs = [
      { a: '1', b: '2', similarity: 0.9 },
      { a: '2', b: '3', similarity: 0.7 },
      { a: '1', b: '3', similarity: 0.1 },
      { a: '3', b: '4', similarity: 0.2 },
    ]
    expect(groupCompanies(['1', '2', '3', '4'], pairs, 0.6)).toEqual([
      ['2', '1', '3'],
      ['4'],
    ])
    // With no vectors at all, each company is its own group.
    expect(groupCompanies(['b', 'a'], [], 0.6)).toEqual([['a'], ['b']])
  })
})

describe('accepting a proposed space', () => {
  it('creates the space, its criteria line and the pinned examples, and the companies leave the list', async () => {
    await route('classify')
    const named = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(async (n) => {
        const name = `Tide ${String(n)} ${tag()}`
        return { id: await nowhere(name), name }
      }),
    )
    const elsewhere = await nowhere(`Elsewhere ${tag()}`)
    const id = await aCard(named)

    const accepted = await Effect.runPromise(
      acceptProgram(id, { type: 'user', id: ADMIN.id }, undefined, {
        name: '  Tidal energy ',
        criteria: 'Tidal and wave power.',
      }),
    )
    if (accepted.kind !== 'space_propose') throw new Error('expected a space')
    const made = (
      await db
        .select({ name: entity.canonicalName, parentId: space.parentId })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId))
        .where(eq(space.entityId, accepted.spaceId))
    ).at(0)
    expect(made).toEqual({ name: 'Tidal energy', parentId: null })
    const line = await db
      .select({ text: standingLine.text, createdBy: standingLine.createdBy })
      .from(standingLine)
      .where(
        and(
          eq(standingLine.spaceId, accepted.spaceId),
          isNull(standingLine.endedAt),
        ),
      )
    expect(line).toEqual([
      { text: 'Tidal and wave power.', createdBy: ADMIN.id },
    ])

    const filed = await db
      .select({
        entityId: entitySpace.entityId,
        createdBy: entitySpace.createdBy,
        isExample: entitySpace.isExample,
      })
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, accepted.spaceId))
    expect(filed).toHaveLength(6)
    expect(filed.every((f) => f.createdBy === ADMIN.id)).toBe(true)
    // The first five in the card's order are the examples.
    expect(
      filed
        .filter((f) => f.isExample)
        .map((f) => f.entityId)
        .sort(),
    ).toEqual(
      named
        .slice(0, 5)
        .map((c) => c.id)
        .sort(),
    )

    const list = await Effect.runPromise(fitsNowhereProgram())
    expect(list.companies.map((c) => c.id)).toEqual([elsewhere])
    // The map grew: the company still fitting nowhere is placed again.
    expect(
      enqueued.filter((e) => e.name === QUEUES.placeEntity).map((e) => e.data),
    ).toEqual([{ entityId: elsewhere, userId: ADMIN.id }])
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, id))).at(0)
        ?.status,
    ).toBe('accepted')
  })

  it('refuses a member, by the accept and by the server fn, and the card stays open', async () => {
    const name = `Kelp ${tag()}`
    const id = await aCard([{ id: await nowhere(name), name }])

    const refused = await Effect.runPromise(
      Effect.flip(acceptProgram(id, { type: 'user', id: MEMBER.id })),
    )
    expect(suggestionMessage(refused)).toBe(ADMIN_ACCEPTS_SPACE)

    session.current = { id: MEMBER.id, role: 'member' }
    const gated = await Effect.runPromise(
      Effect.flip(acceptSpaceProposalProgram(id, DRAFT)),
    )
    expect(gated).toBeInstanceOf(Forbidden)

    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, id))).at(0)
        ?.status,
    ).toBe('open')
    expect((await Effect.runPromise(fitsNowhereProgram())).count).toBe(1)

    // The same card, through the server fn's body as an admin.
    session.current = { id: ADMIN.id, role: 'admin' }
    const spaceId = await Effect.runPromise(
      acceptSpaceProposalProgram(id, DRAFT),
    )
    expect(spaceId).not.toBeNull()
    expect((await Effect.runPromise(fitsNowhereProgram())).count).toBe(0)
  })

  it('refuses a member’s dismiss, and the card stays open', async () => {
    const name = `Shoal ${tag()}`
    const id = await aCard([{ id: await nowhere(name), name }])
    const refused = await Effect.runPromise(
      Effect.flip(rejectProgram(id, { type: 'user', id: MEMBER.id })),
    )
    expect(suggestionMessage(refused)).toBe(ADMIN_DECIDES_SPACE)
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, id))).at(0)
        ?.status,
    ).toBe('open')
    await Effect.runPromise(rejectProgram(id, { type: 'user', id: ADMIN.id }))
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, id))).at(0)
        ?.status,
    ).toBe('rejected')
  })

  it.each([
    ['before its fingerprint is built', false],
    ['when its fingerprint embed failed', true],
  ] as const)(
    'places a company left fitting nowhere against the new space %s',
    async (_, failed) => {
      await route('classify')
      await pinModel()
      // Every space there is fingerprinted, so only the new one lacks one.
      for (const { id } of await db.select({ id: space.entityId }).from(space))
        await Effect.runPromise(
          embedSourceProgram({ ...spaceSource(id), model: standIn }),
        )
      const aName = `Tidal A ${tag()}`
      const a = await nowhere(aName, 'Tidal turbine maker')
      const b = await nowhere(`Tidal B ${tag()}`, 'Tidal turbine blades')
      const id = await aCard([{ id: a, name: aName }])
      const accepted = await Effect.runPromise(
        acceptProgram(id, { type: 'user', id: ADMIN.id }),
      )
      if (accepted.kind !== 'space_propose') throw new Error('expected a space')
      const made = accepted.spaceId
      if (failed) {
        // A failed embed leaves its chunk rows with no vector.
        await Effect.runPromise(
          embedSourceProgram({ ...spaceSource(made), model: standIn }),
        )
        await db
          .update(chunk)
          .set({ embedding: null })
          .where(and(eq(chunk.entityId, made), eq(chunk.sourceKind, 'space')))
      }

      // A classify model that picks the new space wherever it is offered and
      // says yes to it alone.
      const classify = new MockLanguageModelV4({
        provider: 'mock',
        modelId: 'mock-placer',
        doGenerate: (options) => {
          const asked = JSON.stringify(
            options.prompt.filter((m) => m.role === 'user'),
          )
          const answer = asked.includes('Where does')
            ? {
                answers: [
                  {
                    n: 1,
                    pick:
                      asked.includes(made) || asked.includes(DRAFT.name)
                        ? 'does'
                        : 'no',
                  },
                ],
              }
            : {
                picks: asked.includes(made)
                  ? [{ pick: made, confidence: 0.9 }]
                  : [],
                reason: '',
              }
          return Promise.resolve({
            content: [{ type: 'text', text: JSON.stringify(answer) }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
            warnings: [],
          })
        },
      })
      const result = await Effect.runPromise(
        placeCompanyProgram({
          companyId: b,
          memberId: ADMIN.id,
          model: classify,
        }),
      )
      expect(result.status).toBe('placed')
      expect(
        await db
          .select({ spaceId: entitySpace.spaceId })
          .from(entitySpace)
          .where(eq(entitySpace.entityId, b)),
      ).toEqual([{ spaceId: made }])
    },
  )

  it('names in a card only the companies still fitting nowhere when it is written', async () => {
    const lost = { id: await nowhere(`Drift ${tag()}`), name: 'Drift' }
    const filed = { id: await nowhere(`Moored ${tag()}`), name: 'Moored' }
    const anySpace = (await db.select({ id: space.entityId }).from(space)).at(0)
    if (!anySpace) throw new Error('expected a starter space')
    await db
      .insert(entitySpace)
      .values({ entityId: filed.id, spaceId: anySpace.id, createdBy: me })
    const card = (await proposals()).length
    const id = await aCard([filed, lost])
    const row = (
      await db.select().from(suggestion).where(eq(suggestion.id, id))
    ).at(0)
    expect(row?.payload).toMatchObject({
      companies: [{ entityId: lost.id, name: 'Drift' }],
    })
    expect(row?.rationale).toBe('1 company was read and fit no space')
    // Every company filed meanwhile: no card at all.
    const gone = await proposeSpaceWith(db, {
      payload: {
        ...DRAFT,
        parent: null,
        companies: [{ entityId: filed.id, name: 'Moored' }],
      },
      proposedBy: { type: 'system' },
    })
    expect(gone).toEqual({ outcome: 'gone' })
    expect(await proposals()).toHaveLength(card + 1)
  })

  it('refuses criteria past 280 characters, and the card stays open', async () => {
    const name = `Reef ${tag()}`
    const id = await aCard([{ id: await nowhere(name), name }])
    const refused = await Effect.runPromise(
      Effect.flip(
        acceptProgram(id, { type: 'user', id: ADMIN.id }, undefined, {
          criteria: 'z'.repeat(281),
        }),
      ),
    )
    expect(suggestionMessage(refused)).toMatch(/^criteria: /)
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, id))).at(0)
        ?.status,
    ).toBe('open')
  })
})
