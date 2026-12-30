import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  company,
  credential,
  entity,
  entitySpace,
  objectDef,
  space,
  standingLine,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { QUEUES } from '@spaces/core/queue/names'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { setSpaceCriteriaLine } from '@spaces/core/writes/standing/write'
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
import { Forbidden, createSpaceRow } from '#/lib/server/shared'
import { spaceMapProgram } from '#/lib/mcp/tools-read'
import { ADMIN_ACCEPTS_SPACE, ADMIN_DECIDES_SPACE } from '#/lib/inbox/new-space'
import { placeCompanyProgram } from './place'
import { acceptSpaceProposalProgram } from './accept-space'
import { pickSplitGroup, splitSpaceProgram } from './split-space'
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
 * A crowded space proposes a split: the job that groups a space's direct
 * companies by their fingerprints and drafts one child on the writing lane,
 * and the admin's accept that moves the group into it. The writing model is
 * the AI SDK's mock; the embedder is a stand-in that puts a text on the axis
 * its words name (`turbine` on one, `axisN` on axis N), so which companies
 * group is decided by the fixture's words. The rows and filings are real.
 */

const me = FIXTURE_ACTOR.id
const ADMIN = {
  id: 'split-admin',
  name: 'Ada Admin',
  email: 'ada-split@spaces.test',
  emailVerified: true,
  role: 'admin',
}
const MEMBER = {
  id: 'split-member',
  name: 'Mo Member',
  email: 'mo-split@spaces.test',
  emailVerified: true,
  role: 'member',
}

const DRAFT = {
  name: 'Tidal turbines',
  criteria: 'Companies that make turbines for tidal streams.',
}

function writer(draft: { name: string; criteria: string } = DRAFT) {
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
      const axis = /axis(\d+)/.exec(lower)?.[1]
      if (axis !== undefined) return toward(Number(axis))
      return toward(lower.includes('turbine') ? 0 : 700)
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
  await storeCredentialFor(lane)
  await Effect.runPromise(
    setAiRouteProgram({
      lane,
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )
}

async function storeCredentialFor(lane: string) {
  const { storeCredential } = await import('@spaces/core/writes/vault')
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: `sk-ant-test-split-${lane}`,
    meta: {},
    createdBy: me,
  })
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

/** A company, its description embedded by the stand-in. */
async function aCompany(name: string, description: string) {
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

/** A top-level space with a criteria line; its line's id. */
async function aSpace(name: string) {
  const spaceId = await createSpaceRow(name, null, me)
  await db.transaction((tx) =>
    setSpaceCriteriaLine(tx, me, spaceId, `What ${name} holds.`),
  )
  const line = (
    await db
      .select({ id: standingLine.id })
      .from(standingLine)
      .where(
        and(eq(standingLine.spaceId, spaceId), isNull(standingLine.endedAt)),
      )
  ).at(0)
  if (!line) throw new Error('expected a criteria line')
  return { spaceId, lineId: line.id }
}

/** A pin, by `by`. */
const pin = (entityId: string, spaceId: string, by: string = me) =>
  db.insert(entitySpace).values({ entityId, spaceId, createdBy: by })

/** The app's row, as the filing chain writes one. */
const placed = (entityId: string, spaceId: string, lineId: string) =>
  db.insert(entitySpace).values({
    entityId,
    spaceId,
    source: 'ai',
    createdBy: null,
    strength: 'does',
    reason: {
      lineId,
      passage: `desc:${entityId}`,
      model: 'mock-placer',
      batchId: randomUUID(),
    },
  })

const tag = () => randomUUID().slice(0, 6)

type Crowd = {
  spaceId: string
  lineId: string
  label: string
  /** The turbine companies, in the order they were made. */
  group: Array<string>
  rest: Array<string>
}

/**
 * A space of `groupSize` turbine companies and `restSize` others, each on
 * its own axis. The group alternates pins by MEMBER and app rows, the rest
 * are app rows; one more company is filed adjacent and never counts.
 */
async function aCrowd(groupSize: number, restSize: number): Promise<Crowd> {
  const label = `Energy ${tag()}`
  const { spaceId, lineId } = await aSpace(label)
  const group: Array<string> = []
  for (let i = 0; i < groupSize; i++) {
    const id = await aCompany(`Turbo ${String(i)} ${tag()}`, 'Turbine maker')
    if (i % 2 === 0) await pin(id, spaceId, MEMBER.id)
    else await placed(id, spaceId, lineId)
    group.push(id)
  }
  const rest: Array<string> = []
  for (let i = 0; i < restSize; i++) {
    const id = await aCompany(
      `Other ${String(i)} ${tag()}`,
      `Work on axis${String(10 + i)}`,
    )
    await placed(id, spaceId, lineId)
    rest.push(id)
  }
  const adjacent = await aCompany(`Near ${tag()}`, 'Turbine reseller')
  await db.insert(entitySpace).values({
    entityId: adjacent,
    spaceId,
    source: 'ai',
    createdBy: null,
    strength: 'adjacent',
  })
  return { spaceId, lineId, label, group, rest }
}

const splits = () =>
  db.select().from(suggestion).where(eq(suggestion.kind, 'space_split'))

const split = (spaceId: string, model: MockLanguageModelV4 = writer()) =>
  Effect.runPromise(splitSpaceProgram({ memberId: me, spaceId, model }))

const payloadIds = (payload: unknown): Array<string> => {
  const companies: unknown = Reflect.get(Object(payload), 'companies')
  return Array.isArray(companies)
    ? companies.map((c: unknown) => String(Reflect.get(Object(c), 'entityId')))
    : []
}

/** The parent's line in list_spaces: its count, through every space below it. */
const countLine = async (spaceId: string) =>
  (
    await Effect.runPromise(
      spaceMapProgram({ under: spaceId, depth: 3, budget: 8000 }),
    )
  ).outline
    .split('\n')
    .at(0)

beforeAll(async () => {
  await db.insert(user).values([ADMIN, MEMBER]).onConflictDoNothing()
})

beforeEach(async () => {
  enqueued.length = 0
  session.current = null
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(suggestion).where(eq(suggestion.kind, 'space_split'))
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('the grouping rule', () => {
  const ids = Array.from(
    { length: 15 },
    (_, i) => `c${String(i).padStart(2, '0')}`,
  )
  // c03, c07, c11 and c12 close together; every other pair far apart.
  const close = new Set(['c03', 'c07', 'c11', 'c12'])
  const pairs = ids.flatMap((a, i) =>
    ids.slice(i + 1).map((b) => ({
      a,
      b,
      similarity:
        close.has(a) && close.has(b)
          ? a === 'c07' || b === 'c07'
            ? 0.95
            : 0.9
          : 0.1,
    })),
  )

  it('picks the group that stands apart, most central first', () => {
    expect(pickSplitGroup(ids, pairs)).toEqual({
      companies: ['c07', 'c03', 'c11', 'c12'],
      inside: expect.closeTo(0.925, 6),
      across: expect.closeTo(0.1, 6),
    })
  })

  it('gives the same group whatever order the pairs and ids come in', () => {
    const first = pickSplitGroup(ids, pairs)
    expect(pickSplitGroup([...ids].reverse(), [...pairs].reverse())).toEqual(
      first,
    )
  })

  it('finds none in a group of two, a group past half, or one too near the rest', () => {
    const two = pairs.map((p) =>
      p.a === 'c11' || p.b === 'c11' || p.a === 'c12' || p.b === 'c12'
        ? { ...p, similarity: 0.1 }
        : p,
    )
    expect(pickSplitGroup(ids, two)).toBeNull()
    expect(
      pickSplitGroup(['c03', 'c07', 'c11', 'c12', 'c01'], pairs),
    ).toBeNull()
    // Linked, but the rest sits within the margin of the group.
    const near = pairs.map((p) =>
      close.has(p.a) && close.has(p.b)
        ? { ...p, similarity: 0.65 }
        : { ...p, similarity: 0.5 },
    )
    expect(pickSplitGroup(ids, near)).toBeNull()
  })
})

describe('the proposal', () => {
  it('gives a space of fifteen with a clear group of four one card, and a second run none', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(4, 11)
    const model = writer()

    const first = await split(crowd.spaceId, model)
    expect(first.status).toBe('proposed')
    const rows = await splits()
    expect(rows).toHaveLength(1)
    const row = rows.at(0)
    expect(row).toMatchObject({
      entityId: null,
      status: 'open',
      proposedByType: 'user',
      proposedById: me,
      payload: {
        name: DRAFT.name,
        criteria: DRAFT.criteria,
        parent: { spaceId: crowd.spaceId, label: crowd.label },
      },
    })
    // Every pair inside ties, so the most central order is the ids' order.
    expect(payloadIds(row?.payload)).toEqual([...crowd.group].sort())
    expect(JSON.stringify(model.doGenerateCalls.at(0)?.prompt)).toContain(
      `What ${crowd.label} holds.`,
    )

    // One open split per space.
    const second = await split(crowd.spaceId, model)
    expect(second.status).toBe('held')
    expect(await splits()).toHaveLength(1)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('gives a space of eleven none, its adjacent company uncounted', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(4, 7)
    const model = writer()
    expect((await split(crowd.spaceId, model)).status).toBe('small')
    expect(await splits()).toHaveLength(0)
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('proposes nothing with no embedding model set', async () => {
    await route('synthesize')
    const crowd = await aCrowd(4, 11)
    expect((await split(crowd.spaceId)).status).toBe('unembedded')
    expect(await splits()).toHaveLength(0)
  })

  it('gives the same proposal from the same embeddings on a second run', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(5, 11)
    await split(crowd.spaceId)
    const first = (await splits()).at(0)?.payload
    await db.delete(suggestion).where(eq(suggestion.kind, 'space_split'))
    await split(crowd.spaceId)
    const second = (await splits()).at(0)?.payload
    expect(payloadIds(first)).toHaveLength(5)
    expect(second).toEqual(first)
  })

  it('holds a dismissed split back until its group has grown by half', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(4, 11)
    await split(crowd.spaceId)
    const card = (await splits()).at(0)
    if (!card) throw new Error('expected a card')
    await Effect.runPromise(
      rejectProgram(card.id, { type: 'user', id: ADMIN.id }),
    )
    expect((await split(crowd.spaceId)).status).toBe('held')

    // Five is not half again of four; six is.
    const fifth = await aCompany(`Turbo 4 ${tag()}`, 'Turbine blades')
    await placed(fifth, crowd.spaceId, crowd.lineId)
    expect((await split(crowd.spaceId)).status).toBe('held')
    const sixth = await aCompany(`Turbo 5 ${tag()}`, 'Turbine gearboxes')
    await placed(sixth, crowd.spaceId, crowd.lineId)
    expect((await split(crowd.spaceId)).status).toBe('proposed')
    const open = (await splits()).filter((r) => r.status === 'open')
    expect(open).toHaveLength(1)
    expect(payloadIds(open.at(0)?.payload).sort()).toEqual(
      [...crowd.group, fifth, sixth].sort(),
    )
  })

  it('is sent after a placement files a company in a crowded space, keyed by the space', async () => {
    await route('classify')
    await route('synthesize')
    const crowd = await aCrowd(4, 7)
    const small = await aCrowd(3, 3)
    const co = await aCompany(`Newcomer ${tag()}`, 'Turbine maker')
    const wanted = new Set([crowd.spaceId, small.spaceId])
    // Picks both spaces wherever offered, and says yes to each.
    const classify = new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'mock-placer',
      doGenerate: (options) => {
        const asked = JSON.stringify(
          options.prompt.filter((m) => m.role === 'user'),
        )
        const answer = asked.includes('Where does')
          ? {
              answers: [1, 2].map((n) => ({ n, pick: 'does' })),
            }
          : {
              picks: [...wanted]
                .filter((id) => asked.includes(id))
                .map((id) => ({ pick: id, confidence: 0.9 })),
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
      placeCompanyProgram({ companyId: co, memberId: me, model: classify }),
    )
    expect(result.status).toBe('placed')
    const filedIn = (
      await db
        .select({ spaceId: entitySpace.spaceId })
        .from(entitySpace)
        .where(eq(entitySpace.entityId, co))
    ).map((r) => r.spaceId)
    expect(filedIn).toContain(crowd.spaceId)
    // Twelve now in the crowded space; the small one, at seven, sends nothing.
    expect(enqueued.filter((e) => e.name === QUEUES.splitSpace)).toEqual([
      {
        name: QUEUES.splitSpace,
        data: { userId: me, spaceId: crowd.spaceId },
        options: { singletonKey: crowd.spaceId },
      },
    ])
  })
})

describe('accepting a proposed split', () => {
  it('moves exactly the listed companies, keeps who filed each, and leaves the parent’s count', async () => {
    await route('synthesize')
    await pinModel()
    // Six in the group: pins at 0, 2, 4 by MEMBER, app rows at 1, 3, 5.
    const crowd = await aCrowd(6, 11)
    await split(crowd.spaceId)
    const card = (await splits()).at(0)
    if (!card) throw new Error('expected a card')
    const listed = payloadIds(card.payload)
    expect(listed).toEqual([...crowd.group].sort())
    // One listed company leaves the space before the accept: it is skipped.
    const left = listed.at(-1) ?? ''
    await db
      .delete(entitySpace)
      .where(
        and(
          eq(entitySpace.entityId, left),
          eq(entitySpace.spaceId, crowd.spaceId),
        ),
      )
    const before = await countLine(crowd.spaceId)
    const rowsBefore = new Map(
      (
        await db
          .select()
          .from(entitySpace)
          .where(eq(entitySpace.spaceId, crowd.spaceId))
      ).map((r) => [r.entityId, r]),
    )

    const accepted = await Effect.runPromise(
      acceptProgram(card.id, { type: 'user', id: ADMIN.id }, undefined, {
        name: ' Tidal ',
      }),
    )
    if (accepted.kind !== 'space_split') throw new Error('expected a split')
    const child = accepted.spaceId
    const made = (
      await db
        .select({ name: entity.canonicalName, parentId: space.parentId })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId))
        .where(eq(space.entityId, child))
    ).at(0)
    expect(made).toEqual({ name: 'Tidal', parentId: crowd.spaceId })
    const childLine = (
      await db
        .select({ id: standingLine.id, text: standingLine.text })
        .from(standingLine)
        .where(
          and(eq(standingLine.spaceId, child), isNull(standingLine.endedAt)),
        )
    ).at(0)
    expect(childLine?.text).toBe(DRAFT.criteria)

    const moved = listed.filter((id) => id !== left)
    const inChild = await db
      .select()
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, child))
    expect(inChild.map((r) => r.entityId).sort()).toEqual([...moved].sort())
    const stayed = (
      await db
        .select({ id: entitySpace.entityId })
        .from(entitySpace)
        .where(eq(entitySpace.spaceId, crowd.spaceId))
    ).map((r) => r.id)
    for (const id of moved) expect(stayed).not.toContain(id)
    for (const id of crowd.rest) expect(stayed).toContain(id)

    const pins = new Set(crowd.group.filter((_, i) => i % 2 === 0))
    for (const row of inChild) {
      const was = rowsBefore.get(row.entityId)
      if (!was) throw new Error('expected the parent row')
      if (pins.has(row.entityId)) {
        // A pin stays its original person's, whole.
        expect(row).toMatchObject({
          source: 'manual',
          createdBy: MEMBER.id,
          reason: was.reason,
          strength: 'does',
        })
      } else {
        // An app row stays the app's, its reason now the child's line.
        expect(row).toMatchObject({
          source: 'ai',
          createdBy: null,
          strength: 'does',
          reason: {
            lineId: childLine?.id,
            passage: `desc:${row.entityId}`,
            model: 'mock-placer',
            batchId: card.id,
          },
        })
      }
    }
    // Of the first five listed, the pins are the examples.
    const firstFive = moved.slice(0, 5)
    expect(
      inChild
        .filter((r) => r.isExample)
        .map((r) => r.entityId)
        .sort(),
    ).toEqual(firstFive.filter((id) => pins.has(id)).sort())
    expect(accepted.moved).toEqual(moved)

    // The parent still counts each company once, through the child.
    expect(await countLine(crowd.spaceId)).toBe(before)
    expect(before).toContain('· 16 companies ·')
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, card.id))).at(
        0,
      )?.status,
    ).toBe('accepted')
  })

  it('refuses a member’s accept and dismiss, and an admin decides it', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(4, 11)
    await split(crowd.spaceId)
    const card = (await splits()).at(0)
    if (!card) throw new Error('expected a card')

    const refused = await Effect.runPromise(
      Effect.flip(acceptProgram(card.id, { type: 'user', id: MEMBER.id })),
    )
    expect(suggestionMessage(refused)).toBe(ADMIN_ACCEPTS_SPACE)
    const dismissed = await Effect.runPromise(
      Effect.flip(rejectProgram(card.id, { type: 'user', id: MEMBER.id })),
    )
    expect(suggestionMessage(dismissed)).toBe(ADMIN_DECIDES_SPACE)
    session.current = { id: MEMBER.id, role: 'member' }
    const gated = await Effect.runPromise(
      Effect.flip(acceptSpaceProposalProgram(card.id, DRAFT)),
    )
    expect(gated).toBeInstanceOf(Forbidden)
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, card.id))).at(
        0,
      )?.status,
    ).toBe('open')

    session.current = { id: ADMIN.id, role: 'admin' }
    const child = await Effect.runPromise(
      acceptSpaceProposalProgram(card.id, DRAFT),
    )
    expect(child).not.toBeNull()
    expect(
      await db
        .select({ id: entitySpace.entityId })
        .from(entitySpace)
        .where(eq(entitySpace.spaceId, child ?? '')),
    ).toHaveLength(4)
  })

  it('refuses when the parent was archived since', async () => {
    await route('synthesize')
    await pinModel()
    const crowd = await aCrowd(4, 11)
    await split(crowd.spaceId)
    const card = (await splits()).at(0)
    if (!card) throw new Error('expected a card')
    await db
      .update(space)
      .set({ archivedAt: new Date() })
      .where(eq(space.entityId, crowd.spaceId))
    const refused = await Effect.runPromise(
      Effect.flip(acceptProgram(card.id, { type: 'user', id: ADMIN.id })),
    )
    expect(suggestionMessage(refused)).toBe(
      'The space it would split no longer exists',
    )
    expect(
      (await db.select().from(suggestion).where(eq(suggestion.id, card.id))).at(
        0,
      )?.status,
    ).toBe('open')
  })
})
