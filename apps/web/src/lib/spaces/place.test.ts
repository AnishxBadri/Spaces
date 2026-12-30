import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  chunk,
  company,
  credential,
  document,
  entity,
  entitySpace,
  link,
  note,
  objectDef,
  placementCheck,
  space,
  standingLine,
  workspace,
} from '@spaces/db/schema'
import { mandate } from '@spaces/db/schema/workspace'
import { QUEUES } from '@spaces/core/queue/names'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { setSpaceCriteriaProgram } from '@spaces/core/writes/entities/space'
import { storeCredential } from '@spaces/core/writes/vault'
import { enqueued } from '#/test/queue-stub'
import { createSpaceRow } from '#/lib/server/shared'
import { onDocumentExtracted } from '#/lib/documents/on-extracted'
import { saveNoteProgram } from '#/lib/notes/save'
import { afterValuesWrite } from '#/lib/records/after-values-write'
import { embedSourceProgram } from '#/lib/ai/embed-source'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import { setAiRouteProgram } from '#/lib/ai/route'
import { markPlacementWrongProgram } from './placement'
import { PlaceRunFailed, placeCompanyProgram } from './place'
import { PLACE_CHAIN, cutMaterial } from './place-chain'
import {
  placeStatusOf,
  pressSuggestSpacesProgram,
} from '#/lib/ai/suggest-spaces'
import { setAiCapsProgram } from '#/lib/ai/caps'
import { resumeChainProgram } from '#/lib/ai/chain'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * The filing chain end to end: the trigger, the read, the walk or the
 * shortlist, the one decision, the writes through the filings writer and
 * the check. The model is the AI SDK's mock, answering from the question it
 * is handed; the route, the context, the run log and the rows are real.
 */

const me = FIXTURE_ACTOR.id
const ROUTED_MODEL = 'claude-haiku-4-5'

type Strength = 'does' | 'adjacent' | 'no'

/**
 * A classify model: a walk level is answered with the first id of `walk`
 * among its options, and the one decision with `decide(question)`, one
 * strength per numbered space in the order asked.
 */
function placer(opts: {
  walk?: ReadonlyArray<string>
  decide: (asked: string) => ReadonlyArray<Strength>
}) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-placer',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      const answer = asked.includes('Where does')
        ? {
            answers: opts.decide(asked).map((pick, i) => ({ n: i + 1, pick })),
          }
        : {
            picks: (opts.walk ?? [])
              .filter((id) => asked.includes(id))
              .slice(0, 1)
              .map((id) => ({ pick: id, confidence: 0.9 })),
            reason: 'From the deck.',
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

/** A model whose every answer is in no shape a decision reads. */
const garbled = (
  when: (asked: string) => boolean,
  otherwise: MockLanguageModelV4,
) =>
  new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-garbled',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      if (!when(asked)) return otherwise.doGenerate(options)
      return Promise.resolve({
        content: [{ type: 'text', text: '{"nothing": "useful"}' }],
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

/** The failure a program ended with; it must not succeed. */
async function failureOf<TValue, TError>(e: Effect.Effect<TValue, TError>) {
  const result = await Effect.runPromise(Effect.result(e))
  if (result._tag === 'Success') throw new Error('expected a failure')
  return result.failure
}

const runRows = (companyId: string) =>
  db
    .select({ id: aiRun.id, status: aiRun.status, error: aiRun.error })
    .from(aiRun)
    .where(eq(aiRun.entityId, companyId))

const userParts = (m: MockLanguageModelV4) =>
  m.doGenerateCalls.map((c) =>
    JSON.stringify(c.prompt.filter((p) => p.role === 'user')),
  )

async function routeClassify() {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: 'sk-ant-test-place-0000',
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
  if (description !== undefined)
    await Effect.runPromise(
      setValuesEffect({
        entityId: row.id,
        patch: { description },
        actor: { type: 'user', id: me },
      }),
    )
  return row.id
}

async function aSpace(
  name: string,
  parentId: string | null,
  criteria?: string,
) {
  const id = await createSpaceRow(name, parentId, me)
  if (criteria !== undefined)
    await Effect.runPromise(setSpaceCriteriaProgram(me, { id, criteria }))
  return id
}

const liveLine = async (spaceId: string) =>
  (
    await db
      .select({ id: standingLine.id })
      .from(standingLine)
      .where(
        and(eq(standingLine.spaceId, spaceId), isNull(standingLine.endedAt)),
      )
  ).at(0)?.id

/** A shared deck filed on the company, extracted and not yet cut into chunks. */
async function aDeck(companyId: string, text: string) {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'document', canonicalName: 'Deck' })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('entity insert returned nothing')
  await db.insert(document).values({
    entityId: ent.id,
    filename: 'deck.txt',
    kind: 'deck',
    sourceClass: 'manual',
    extractionStatus: 'done',
    extractedText: text,
    uploadedBy: me,
  })
  await db.insert(link).values({
    fromEntityId: ent.id,
    toEntityId: companyId,
    relation: 'tagged_in',
    source: 'manual',
  })
  return ent.id
}

async function aNote(
  companyId: string,
  body: string,
  visibility: 'shared' | 'private',
) {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Call' })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('entity insert returned nothing')
  await db.insert(note).values({
    entityId: ent.id,
    title: 'Call',
    bodyMd: body,
    authorId: me,
    visibility,
  })
  await db.insert(link).values({
    fromEntityId: ent.id,
    toEntityId: companyId,
    relation: 'tagged_in',
    source: 'manual',
  })
  return ent.id
}

const filingsOf = (companyId: string) =>
  db.select().from(entitySpace).where(eq(entitySpace.entityId, companyId))

const checkOf = async (companyId: string) =>
  (
    await db
      .select()
      .from(placementCheck)
      .where(eq(placementCheck.entityId, companyId))
  ).at(0)

const runsOf = (companyId: string) =>
  db.select({ id: aiRun.id }).from(aiRun).where(eq(aiRun.entityId, companyId))

const place = (companyId: string, model: MockLanguageModelV4) =>
  Effect.runPromise(placeCompanyProgram({ companyId, memberId: me, model }))

/** An energy tree: Energy › Storage, and Aerospace beside it. */
async function aTree() {
  const tag = randomUUID().slice(0, 6)
  const energy = await aSpace(
    `Energy ${tag}`,
    null,
    'Companies that make, move or store energy',
  )
  const storage = await aSpace(
    `Storage ${tag}`,
    energy,
    'Grid-scale battery storage, not consumer cells',
  )
  const aero = await aSpace(`Aerospace ${tag}`, null, 'Aircraft and rockets')
  return { energy, storage, aero }
}

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(mandate).where(isNotNull(mandate.id))
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('a company with a deck', () => {
  it('is placed after extraction with no person involved, the row naming its line and passage', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const co = await aCompany(`Voltstack ${randomUUID().slice(0, 6)}`)
    const deck = await aDeck(
      co,
      'Voltstack builds grid batteries for utilities.',
    )

    // Extraction's follow-on lanes send the chain, as the deck's uploader.
    await Effect.runPromise(onDocumentExtracted(deck))
    const sent = enqueued.filter((e) => e.name === QUEUES.placeEntity)
    expect(sent).toEqual([
      {
        name: QUEUES.placeEntity,
        data: { entityId: co, userId: me },
        options: { singletonKey: co },
      },
    ])

    // The job's body, as the worker runs it from that payload.
    const model = placer({
      walk: [energy, storage],
      decide: () => ['does'],
    })
    const result = await place(co, model)
    expect(result).toMatchObject({ status: 'placed' })
    expect(result.line).toMatch(/^Placed in 1 space · Storage /)

    const rows = await filingsOf(co)
    expect(rows).toHaveLength(1)
    expect(rows.at(0)).toMatchObject({
      spaceId: storage,
      source: 'ai',
      createdBy: null,
      strength: 'does',
      reasonExampleId: null,
      reason: {
        lineId: await liveLine(storage),
        passage: `doc:${deck}#0`,
        model: ROUTED_MODEL,
        batchId: result.runId,
      },
    })
    expect(await checkOf(co)).toMatchObject({ outcome: 'placed' })
    // Two walk levels, then one decision over the candidates.
    expect(model.doGenerateCalls).toHaveLength(3)
    const decided = userParts(model).at(-1) ?? ''
    expect(decided).toContain('Grid-scale battery storage')
    expect(decided).toContain('Companies that make, move or store energy')
  })

  it('asks no model and opens no run the second time, with nothing changed', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const co = await aCompany(`Gridwell ${randomUUID().slice(0, 6)}`)
    await aDeck(co, 'Gridwell builds grid batteries.')
    const model = placer({ walk: [energy, storage], decide: () => ['does'] })
    await place(co, model)
    const calls = model.doGenerateCalls.length
    const runs = (await runsOf(co)).length
    const before = await filingsOf(co)

    const again = await place(co, model)
    expect(again.status).toBe('unchanged')
    expect(again.line).toMatch(/^Placed in 1 space · Storage /)
    expect(model.doGenerateCalls).toHaveLength(calls)
    expect(await runsOf(co)).toHaveLength(runs)
    expect(await filingsOf(co)).toEqual(before)
  })
})

describe('what a person decided stands', () => {
  it('never asks about a pin, and a no takes back only the app’s own row', async () => {
    await routeClassify()
    const { energy, storage, aero } = await aTree()
    const co = await aCompany(
      `Skyvolt ${randomUUID().slice(0, 6)}`,
      'Batteries for the grid',
    )
    await db
      .insert(entitySpace)
      .values({ entityId: co, spaceId: aero, createdBy: me })
    await place(co, placer({ walk: [energy, storage], decide: () => ['does'] }))
    expect((await filingsOf(co)).map((r) => r.spaceId).sort()).toEqual(
      [aero, storage].sort(),
    )

    // New material, and the model now reads it as fitting nothing.
    await Effect.runPromise(
      setValuesEffect({
        entityId: co,
        patch: { description: 'Batteries for satellites' },
        actor: { type: 'user', id: me },
      }),
    )
    const no = placer({
      walk: [],
      decide: (asked) =>
        asked
          .split('\\n')
          .filter((l) => /^\d+\./.test(l))
          .map(() => 'no'),
    })
    const result = await place(co, no)
    expect(result.status).toBe('no_match')
    expect(result.line).toBe('Fits no space yet')
    const rows = await filingsOf(co)
    expect(rows).toEqual([
      expect.objectContaining({
        spaceId: aero,
        source: 'manual',
        createdBy: me,
      }),
    ])
    // The pinned space was in no question.
    for (const asked of userParts(no)) expect(asked).not.toContain(aero)
    expect(await checkOf(co)).toMatchObject({ outcome: 'no_match' })
  })

  it('keeps a Wrong out until the space’s criteria change', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const co = await aCompany(
      `Cellfast ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    // Yes for Storage alone, so the walk's other ends are turned down.
    const yes = () =>
      placer({
        walk: [energy, storage],
        decide: (asked) =>
          asked
            .split('\\n')
            .flatMap((l) =>
              /^\d+\. /.test(l) ? [l.includes('Storage') ? 'does' : 'no'] : [],
            ),
      })
    await place(co, yes())
    await Effect.runPromise(
      markPlacementWrongProgram({
        entityId: co,
        spaceId: storage,
        actorId: me,
      }),
    )

    await Effect.runPromise(
      setValuesEffect({
        entityId: co,
        patch: { description: 'Grid batteries, now in Spain' },
        actor: { type: 'user', id: me },
      }),
    )
    // Asked again (the material moved), the model still says yes: the
    // refusal stands, and the walk no longer offers the space.
    const refused = yes()
    expect((await place(co, refused)).status).toBe('no_match')
    expect(await filingsOf(co)).toEqual([])
    for (const asked of userParts(refused)) expect(asked).not.toContain(storage)

    await Effect.runPromise(
      setSpaceCriteriaProgram(me, {
        id: storage,
        criteria: 'Grid-scale storage of any chemistry',
      }),
    )
    expect((await place(co, yes())).status).toBe('placed')
    expect((await filingsOf(co)).map((r) => r.spaceId)).toEqual([storage])
  })
})

describe('the material', () => {
  it('is cut by its own order alone: the description, then one passage of each source before any second', () => {
    const co = randomUUID()
    const [a, b] = [randomUUID(), randomUUID()].sort()
    const p = (r: string, n: number) => ({ ref: r, text: 'x'.repeat(n) })
    const read = [
      p(`doc:${b}#0`, 30),
      p(`doc:${a}#1`, 30),
      p(`note:${b}`, 30),
      p(`doc:${a}#0`, 30),
      p(`attr:${co}:description`, 30),
    ]
    const cut = (budget: number) => cutMaterial(read, budget).map((x) => x.ref)
    expect(cut(1000)).toEqual([
      `attr:${co}:description`,
      `doc:${a}#0`,
      `doc:${b}#0`,
      `note:${b}`,
      `doc:${a}#1`,
    ])
    // Whole or left out, and the same however the read was ordered.
    expect(cut(100)).toEqual([
      `attr:${co}:description`,
      `doc:${a}#0`,
      `doc:${b}#0`,
    ])
    expect(cutMaterial([...read].reverse(), 100).map((x) => x.ref)).toEqual(
      cut(100),
    )
  })
})

describe('outcomes', () => {
  it('ends no_material for a company with only a name, asking nothing', async () => {
    await routeClassify()
    await aTree()
    const co = await aCompany(`Nameonly ${randomUUID().slice(0, 6)}`)
    const model = placer({ decide: () => ['does'] })
    const result = await place(co, model)
    expect(result).toMatchObject({
      status: 'no_material',
      line: 'Nothing to read yet',
    })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await checkOf(co)).toMatchObject({
      outcome: 'no_material',
      materialHash: null,
      criteriaHash: null,
    })
    expect(await filingsOf(co)).toEqual([])
    // Asked again, the check already says so: no run is opened.
    expect((await place(co, model)).status).toBe('unchanged')
    expect(await runsOf(co)).toHaveLength(1)
  })

  it('does nothing with no model routed to classify', async () => {
    await aTree()
    const co = await aCompany(
      `Unrouted ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    const model = placer({ decide: () => ['does'] })
    expect((await place(co, model)).status).toBe('unrouted')
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await runsOf(co)).toEqual([])
    expect(await checkOf(co)).toBeUndefined()
  })

  it('reads a private note never, and sends the mandate first', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const co = await aCompany(`Quietco ${randomUUID().slice(0, 6)}`)
    await aNote(co, 'PRIVATE-MARK the founder is leaving', 'private')
    await aNote(co, 'Quietco sells grid batteries.', 'shared')
    const memo = (
      await db
        .insert(entity)
        .values({ kind: 'note', canonicalName: 'Mandate', createdBy: me })
        .returning({ id: entity.id })
    ).at(0)
    if (!memo) throw new Error('insert returned nothing')
    await db.insert(note).values({
      entityId: memo.id,
      authorId: me,
      kind: 'memo',
      bodyMd: 'MANDATE-MARK we back energy hardware',
      visibility: 'shared',
    })
    await db.insert(mandate).values({ noteEntityId: memo.id, stages: ['Seed'] })

    const model = placer({ walk: [energy, storage], decide: () => ['does'] })
    expect((await place(co, model)).status).toBe('placed')
    for (const call of model.doGenerateCalls) {
      const whole = JSON.stringify(call.prompt)
      expect(whole).not.toContain('PRIVATE-MARK')
      const system = JSON.stringify(call.prompt.at(0))
      expect(system).toContain('MANDATE-MARK')
      expect(system.indexOf('MANDATE-MARK')).toBeLessThan(
        system.indexOf('Quietco sells grid batteries'),
      )
    }
  })
})

describe('the triggers', () => {
  it('a shared note’s save sends the chain for the company it is filed on; a private one’s does not', async () => {
    await routeClassify()
    const co = await aCompany(`Notedco ${randomUUID().slice(0, 6)}`)
    const shared = await aNote(co, 'First call', 'shared')
    const quiet = await aNote(co, 'Mine', 'private')
    await Effect.runPromise(saveNoteProgram(me, { id: quiet, title: 'Mine' }))
    expect(enqueued.filter((e) => e.name === QUEUES.placeEntity)).toEqual([])
    await Effect.runPromise(saveNoteProgram(me, { id: shared, title: 'Call' }))
    expect(enqueued.filter((e) => e.name === QUEUES.placeEntity)).toEqual([
      expect.objectContaining({ data: { entityId: co, userId: me } }),
    ])
  })

  it('a person’s description change sends it; a chain’s own write and an import do not', async () => {
    await routeClassify()
    const co = await aCompany(`Descco ${randomUUID().slice(0, 6)}`)
    const write = (
      actor: Parameters<typeof setValuesEffect>[0]['actor'],
      description: string,
      source?: 'import',
    ) =>
      Effect.runPromise(
        setValuesEffect({
          entityId: co,
          patch: { description },
          actor,
          ...(source === undefined ? {} : { source }),
        }).pipe(Effect.tap(afterValuesWrite)),
      )
    await write(
      {
        type: 'user',
        id: me,
        via: { chain: 'Place a company', runId: randomUUID() },
      },
      'By the chain',
    )
    await write({ type: 'user', id: me }, 'Imported', 'import')
    expect(enqueued.filter((e) => e.name === QUEUES.placeEntity)).toEqual([])
    await write({ type: 'user', id: me }, 'By a person')
    expect(enqueued.filter((e) => e.name === QUEUES.placeEntity)).toEqual([
      expect.objectContaining({ data: { entityId: co, userId: me } }),
    ])
  })

  it('sends nothing while classify is unrouted', async () => {
    const co = await aCompany(`Quiet ${randomUUID().slice(0, 6)}`)
    const deck = await aDeck(co, 'A deck')
    await Effect.runPromise(onDocumentExtracted(deck))
    expect(enqueued.filter((e) => e.name === QUEUES.placeEntity)).toEqual([])
  })

  it('Suggest spaces on a company sends the chain; on a person it suggests as before', async () => {
    await routeClassify()
    const co = await aCompany(`Pressco ${randomUUID().slice(0, 6)}`)
    const person = (
      await db
        .insert(entity)
        .values({ kind: 'person', canonicalName: 'Ada Pressed' })
        .returning({ id: entity.id })
    ).at(0)
    if (!person) throw new Error('insert returned nothing')
    expect(await Effect.runPromise(pressSuggestSpacesProgram(co, me))).toEqual({
      status: 'queued',
    })
    expect(
      await Effect.runPromise(pressSuggestSpacesProgram(person.id, me)),
    ).toEqual({ status: 'queued' })
    expect(enqueued.map((e) => [e.name, e.data.entityId])).toEqual([
      [QUEUES.placeEntity, co],
      [QUEUES.suggestSpaces, person.id],
    ])
  })
})

describe('review: a run that cannot finish records nothing', () => {
  it('an unreadable decision fails the run, and no check or row is written', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const co = await aCompany(
      `Garbleco ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    const model = garbled(
      (asked) => asked.includes('Where does'),
      placer({ walk: [energy, storage], decide: () => ['does'] }),
    )
    const failure = await failureOf(
      placeCompanyProgram({ companyId: co, memberId: me, model }),
    )
    expect(failure).toBeInstanceOf(PlaceRunFailed)
    expect(await checkOf(co)).toBeUndefined()
    expect(await filingsOf(co)).toEqual([])
    expect((await runRows(co)).map((r) => r.status)).toEqual(['failed'])
  })

  it('an unreadable walk fails the run too', async () => {
    await routeClassify()
    await aTree()
    const co = await aCompany(
      `Garblewalk ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    const model = garbled(() => true, placer({ decide: () => ['does'] }))
    expect(
      await failureOf(
        placeCompanyProgram({ companyId: co, memberId: me, model }),
      ),
    ).toBeInstanceOf(PlaceRunFailed)
    expect(await checkOf(co)).toBeUndefined()
  })

  it('material left out only as sensitive leaves the company as it stands', async () => {
    await routeClassify()
    const { storage } = await aTree()
    const co = await aCompany(`Hushco ${randomUUID().slice(0, 6)}`)
    const deck = await aDeck(co, 'Hushco builds grid batteries.')
    await db.insert(chunk).values({
      entityId: deck,
      sourceKind: 'document',
      idx: 0,
      text: 'Hushco builds grid batteries.',
      sensitive: true,
    })
    await db.insert(entitySpace).values({
      entityId: co,
      spaceId: storage,
      source: 'ai',
      createdBy: null,
    })
    const model = placer({ decide: () => ['does'] })
    expect((await place(co, model)).status).toBe('sensitive')
    expect(model.doGenerateCalls).toHaveLength(0)
    expect((await filingsOf(co)).map((r) => r.spaceId)).toEqual([storage])
    expect(await checkOf(co)).toBeUndefined()
  })
})

describe('review: the cap', () => {
  it('keeps one parked run per company: a newer run supersedes the parked one', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    // Spend today's tokens first, so a cap of one refuses the next call.
    const warm = await aCompany(
      `Warmco ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    await place(
      warm,
      placer({ walk: [energy, storage], decide: () => ['does'] }),
    )
    const co = await aCompany(
      `Capco ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: 1, perRunTokens: null }),
    )
    try {
      const model = placer({ walk: [energy, storage], decide: () => ['does'] })
      expect((await place(co, model)).status).toBe('parked')
      await Effect.runPromise(
        setValuesEffect({
          entityId: co,
          patch: { description: 'Grid batteries, and now inverters' },
          actor: { type: 'user', id: me },
        }),
      )
      expect((await place(co, model)).status).toBe('parked')
      const runs = await runRows(co)
      expect(runs.filter((r) => r.status === 'parked')).toHaveLength(1)
      expect(runs.filter((r) => r.status === 'failed')).toEqual([
        expect.objectContaining({
          error: 'Superseded by a newer placement run',
        }),
      ])
    } finally {
      await Effect.runPromise(
        setAiCapsProgram({ dailyTokens: null, perRunTokens: null }),
      )
    }
  })

  it('a resumed run that read before a newer check writes nothing over it', async () => {
    await routeClassify()
    const { energy, storage } = await aTree()
    const warm = await aCompany(
      `Warmer ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    await place(
      warm,
      placer({ walk: [energy, storage], decide: () => ['does'] }),
    )
    const co = await aCompany(
      `Staleco ${randomUUID().slice(0, 6)}`,
      'Grid batteries',
    )
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: 1, perRunTokens: null }),
    )
    const parked = await place(co, placer({ decide: () => ['does'] }))
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: null, perRunTokens: null }),
    )
    expect(parked.status).toBe('parked')
    if (parked.runId === null) throw new Error('no parked run')

    // While the parked run resumes, a newer run reads, places and checks.
    const newer = placer({ walk: [energy, storage], decide: () => ['does'] })
    const older = placer({ walk: [energy, storage], decide: () => ['no'] })
    let ranNewer = false
    const meanwhile = new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'mock-meanwhile',
      doGenerate: async (options) => {
        if (!ranNewer) {
          ranNewer = true
          expect((await place(co, newer)).status).toBe('placed')
        }
        return older.doGenerate(options)
      },
    })
    const checked = await checkOf(co)
    const resumed = await Effect.runPromise(
      resumeChainProgram(PLACE_CHAIN, parked.runId, { model: meanwhile }),
    )
    expect(checked).toBeUndefined()
    expect(resumed).toMatchObject({
      status: 'done',
      output: { outcome: 'superseded' },
    })
    expect(await checkOf(co)).toMatchObject({ outcome: 'placed' })
    expect((await filingsOf(co)).map((r) => r.spaceId)).toEqual([storage])
  })
})

describe('review: the press reads a failed run as a failure', () => {
  const job = (state: 'completed' | 'failed', reason: string) => ({
    state,
    output: { reason },
    createdOn: new Date(0),
  })
  it('a failed job is failed, and only a placed line is a success', () => {
    expect(placeStatusOf([job('failed', 'Anthropic did not answer')])).toEqual({
      state: 'failed',
      message: 'Anthropic did not answer',
      at: new Date(0).toISOString(),
    })
    expect(
      placeStatusOf([job('completed', 'Fits no space yet')]),
    ).toMatchObject({
      state: 'placed',
      placed: false,
    })
    expect(
      placeStatusOf([job('completed', 'Daily AI cap reached')]),
    ).toMatchObject({ placed: false })
    expect(
      placeStatusOf([job('completed', 'Placed in 1 space · Storage')]),
    ).toMatchObject({ placed: true })
  })
})

// ---------- with an embedding model ----------

/** A text lands on the axis of the first topic word it holds. */
const TOPICS = ['turbine', 'payment'] as const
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
      return out
    }),
    usage: { tokens: values.length },
    warnings: [],
  }),
})

describe('with an embedding model', () => {
  it('asks one decision over the shortlist and names the example it sits nearest', async () => {
    await routeClassify()
    await Effect.runPromise(
      saveEmbeddingKeyProgram(me, {
        provider: 'openai',
        key: 'sk-embed-test-place',
      }),
    )
    await Effect.runPromise(
      pinEmbeddingProgram({
        provider: 'openai',
        model: 'text-embedding-3-small',
      }),
    )
    const embedded = async (companyName: string, description: string) => {
      const id = await aCompany(companyName)
      const written = await Effect.runPromise(
        setValuesEffect({
          entityId: id,
          patch: { description },
          actor: { type: 'user', id: me },
        }),
      )
      for (const s of written.reembed)
        await Effect.runPromise(embedSourceProgram({ ...s, model: standIn }))
      return id
    }
    const tag = randomUUID().slice(0, 6)
    const wind = await aSpace(`Wind ${tag}`, null, 'Turbine makers')
    const pay = await aSpace(`Payments ${tag}`, null, 'Payment rails')
    const example = await embedded(`Gustworks ${tag}`, 'Offshore turbine maker')
    await db.insert(entitySpace).values({
      entityId: example,
      spaceId: wind,
      createdBy: me,
      isExample: true,
    })
    // Every live space fingerprinted, the starter tree's too: a space
    // with none would send the run to the walk.
    for (const { id } of await db.select({ id: space.entityId }).from(space))
      await Effect.runPromise(
        embedSourceProgram({ ...spaceSource(id), model: standIn }),
      )
    expect(pay).not.toBe(wind)
    const co = await embedded(`Bladeco ${tag}`, 'Builds turbine blades')

    const model = placer({
      decide: (asked) =>
        asked
          .split('\\n')
          .flatMap((l) =>
            /^\d+\. /.test(l) ? [l.includes('Wind') ? 'does' : 'no'] : [],
          ),
    })
    expect((await place(co, model)).status).toBe('placed')
    // No walk: the shortlist chose, and one decision was asked.
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(await filingsOf(co)).toEqual([
      expect.objectContaining({
        spaceId: wind,
        reasonExampleId: example,
        reason: expect.objectContaining({
          passage: `attr:${co}:description`,
          lineId: await liveLine(wind),
        }),
      }),
    ])
  })
})

async function pinStandIn() {
  await Effect.runPromise(
    saveEmbeddingKeyProgram(me, {
      provider: 'openai',
      key: 'sk-embed-test-place',
    }),
  )
  await Effect.runPromise(
    pinEmbeddingProgram({
      provider: 'openai',
      model: 'text-embedding-3-small',
    }),
  )
}

const embedDescription = async (companyId: string) => {
  const { attributeSource } =
    await import('@spaces/core/writes/ai/chunk-sources')
  await Effect.runPromise(
    embedSourceProgram({
      ...attributeSource(companyId, 'description'),
      model: standIn,
    }),
  )
}

describe('review: the shortlist reads only current chunks', () => {
  it('walks when a description changed since its chunks were cut', async () => {
    await routeClassify()
    await pinStandIn()
    const tag = randomUUID().slice(0, 6)
    const wind = await aSpace(`Wind ${tag}`, null, 'Turbine makers')
    const pay = await aSpace(`Payments ${tag}`, null, 'Payment rails')
    for (const id of [wind, pay])
      await Effect.runPromise(
        embedSourceProgram({ ...spaceSource(id), model: standIn }),
      )
    const co = await aCompany(`Shiftco ${tag}`, 'Builds turbine blades')
    await embedDescription(co)
    // The edit lands; its embed job has not run yet.
    await Effect.runPromise(
      setValuesEffect({
        entityId: co,
        patch: { description: 'Now takes payment by card' },
        actor: { type: 'user', id: me },
      }),
    )
    const model = placer({ walk: [pay], decide: () => ['does'] })
    expect((await place(co, model)).status).toBe('placed')
    expect(
      userParts(model).some((a) =>
        a.includes('Which of these top-level spaces'),
      ),
    ).toBe(true)
    expect((await filingsOf(co)).map((r) => r.spaceId)).toEqual([pay])
  })

  it('a walk then a shortlist over the same material and tree asks nothing the second time', async () => {
    await routeClassify()
    await pinStandIn()
    const tag = randomUUID().slice(0, 6)
    const wind = await aSpace(`Wind ${tag}`, null, 'Turbine makers')
    await Effect.runPromise(
      embedSourceProgram({ ...spaceSource(wind), model: standIn }),
    )
    const co = await aCompany(`Walkfirst ${tag}`, 'Offshore turbine farms')
    const model = placer({
      walk: [wind],
      decide: (asked) =>
        asked
          .split('\\n')
          .flatMap((l) =>
            /^\d+\. /.test(l) ? [l.includes('Wind') ? 'does' : 'no'] : [],
          ),
    })
    expect((await place(co, model)).status).toBe('placed')
    expect(
      userParts(model).some((a) =>
        a.includes('Which of these top-level spaces'),
      ),
    ).toBe(true)
    const calls = model.doGenerateCalls.length
    await embedDescription(co)
    expect((await place(co, model)).status).toBe('unchanged')
    expect(model.doGenerateCalls).toHaveLength(calls)
  })
})
