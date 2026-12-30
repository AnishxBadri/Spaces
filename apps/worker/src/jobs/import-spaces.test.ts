import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  credential,
  entity,
  entitySpace,
  importBatch,
  importRow,
  space,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import type { RecordRowPlan } from '@spaces/db/schema/import'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { QUEUES } from '@spaces/core/queue/names'
import { objectIdForKindAsync } from '@spaces/core/writes/attributes/objects'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { storeCredential } from '@spaces/core/writes/vault'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { enqueued } from '#web/test/queue-stub'
import {
  loadImportSpaceQuestionProgram,
  pressImportSpacesProgram,
} from '#web/lib/import/space-question'
import { setAiRouteProgram } from '#web/lib/ai/route'
import { setEntitySensitiveProgram } from '#web/lib/ai/sensitivity-for'
import {
  listInboxProgram,
  listOpenSuggestionTitlesProgram,
} from '#web/lib/inbox/queue'
import type { InboxRow } from '#web/lib/inbox/queue'
import { runHeldDecisionProgram } from '#web/lib/inbox/held-commit'
import { JobPermanent } from '../run-job'
import { runSuggestSpaces } from './suggest-spaces'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))
vi.mock('#web/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}))

/**
 * After an import, the space question for the companies no label placed:
 * the batch report's offer and tally, the press, the record's own job run
 * with the batch, and its answers under each space in Review. Through an
 * injected model (`MockLanguageModelV4`); the route, the sensitivity read,
 * the run log and the suggestion rows are real.
 */

const USER = FIXTURE_ACTOR.id
const FILE = 'pipeline-2026.csv'

type Answer = {
  spaces: Array<{ spaceId: string; confidence: number }>
  reason: string
}

/** The decision's wire form of an answer: each space id as a pick. */
const wire = ({ spaces, reason }: Answer) => ({
  picks: spaces.map(({ spaceId, confidence }) => ({
    pick: spaceId,
    confidence,
  })),
  reason,
})

/** A model answering each call from the record its question names. */
function answering(answerFor: (asked: string) => Answer) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: (options) =>
      Promise.resolve({
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              wire(answerFor(JSON.stringify(options.prompt))),
            ),
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 40,
            noCache: 40,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 10, text: 10, reasoning: undefined },
        },
        warnings: [],
      }),
  })
}

async function routeClassify() {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: 'sk-ant-test-import-spaces',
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
}

async function capAt(dailyTokens: number) {
  const settings = { ai_caps: { daily_tokens: dailyTokens } }
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings })
    .onConflictDoUpdate({ target: workspace.id, set: { settings } })
}

async function mkEntity(
  kind: 'space' | 'company' | 'deal',
  name: string,
  values: Record<string, string> = {},
) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name, values })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  return row.id
}

async function mkSpace(name: string, path: string) {
  const id = await mkEntity('space', name)
  await db
    .insert(space)
    .values({ entityId: id, parentId: null, slug: path, path })
  return id
}

const file = (entityId: string, spaceId: string) =>
  db.insert(entitySpace).values({ entityId, spaceId, source: 'manual' })

/** A committed row's plan: what the receipt reads back. */
const plan = (
  name: string,
  more: Partial<RecordRowPlan> = {},
): RecordRowPlan => ({
  verdict: 'create',
  creator: 'resolveEntity',
  name,
  patch: {},
  identity: {},
  errors: [],
  skippedCells: [],
  ...more,
})

/** A committed records batch whose rows landed on these records. */
async function mkBatch(
  kind: 'company' | 'deal',
  rows: Array<{ entityId: string; plan: RecordRowPlan }>,
) {
  const batch = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'e'.repeat(64),
        filename: FILE,
        sizeBytes: 100,
        sheet: 'sheet',
        sheets: ['sheet'],
        headerRow: 0,
        header: ['Name'],
        mode: 'records',
        targetObjectId: await objectIdForKindAsync(kind),
        status: 'committed',
        rowCount: rows.length,
        createdBy: USER,
      })
      .returning({ id: importBatch.id })
  ).at(0)
  if (!batch) throw new Error('insert returned nothing')
  await db.insert(importRow).values(
    rows.map((r, i) => ({
      batchId: batch.id,
      rowNum: i + 1,
      cells: [r.plan.name ?? ''],
      plan: r.plan,
      verdict: r.plan.verdict,
      entityId: r.entityId,
    })),
  )
  return batch.id
}

const question = (batchId: string) =>
  Effect.runPromise(loadImportSpaceQuestionProgram(batchId, USER))

const press = (batchId: string) =>
  Effect.runPromise(pressImportSpacesProgram(batchId, USER))

/** Each queued job for a company, run through the worker's body. */
async function work(model: MockLanguageModelV4, only?: ReadonlyArray<string>) {
  for (const job of enqueued) {
    if (job.name !== QUEUES.suggestSpaces) continue
    const data = {
      entityId: String(job.data.entityId),
      userId: String(job.data.userId),
      batchId: String(job.data.batchId),
    }
    if (only !== undefined && !only.includes(data.entityId)) continue
    await Effect.runPromise(
      Effect.result(runSuggestSpaces(data, { model })),
    ).then((r) => {
      if (r._tag === 'Failure' && !(r.failure instanceof JobPermanent))
        throw new Error('the job failed unexpectedly')
    })
  }
}

const heads = (rows: ReadonlyArray<InboxRow>, batchId: string) =>
  rows.flatMap((r) =>
    r.kind === 'space_answers' && r.id.startsWith(`import:${batchId}:`)
      ? [r]
      : [],
  )

let energy: string
let aero: string
let volt: string
let ace: string
let filed: string

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(workspace).where(eq(workspace.id, 1))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const tag = Math.random().toString(36).slice(2, 8)
  energy = await mkSpace('Energy', `en_${tag}`)
  aero = await mkSpace('Aerospace', `aero_${tag}`)
  volt = await mkEntity('company', `Voltstack ${tag}`)
  ace = await mkEntity('company', `Acewing ${tag}`)
  filed = await mkEntity('company', `Gridwell ${tag}`)
  await file(filed, energy)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Voltstack: Energy and Aerospace; Acewing: Energy. */
const model = () =>
  answering((asked) => ({
    spaces: asked.includes('Voltstack')
      ? [
          { spaceId: energy, confidence: 0.8 },
          { spaceId: aero, confidence: 0.6 },
        ]
      : [{ spaceId: energy, confidence: 0.7 }],
    reason: 'Builds grid batteries.\nMore detail.',
  }))

describe('the batch report’s offer', () => {
  it('counts the companies in no space, and is not drawn when every company landed in one', async () => {
    await routeClassify()
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
      { entityId: ace, plan: plan('Acewing', { unmappedLabels: ['Deep'] }) },
      { entityId: filed, plan: plan('Gridwell', { spaces: [energy] }) },
    ])
    expect(await question(batch)).toEqual({ total: 2, asked: 0, left: 2 })

    const landed = await mkBatch('company', [
      { entityId: filed, plan: plan('Gridwell', { spaces: [energy] }) },
    ])
    expect(await question(landed)).toBeNull()
  })

  it('is not drawn when the classify lane has no route', async () => {
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
    ])
    expect(await question(batch)).toBeNull()
    expect((await press(batch)).status).toBe('refused')
    expect(enqueued).toEqual([])
  })

  it('a deal import offers its companies, never the deals', async () => {
    await routeClassify()
    const dealA = await mkEntity('deal', 'Voltstack seed', { company: volt })
    const dealB = await mkEntity('deal', 'Acewing A', { company: ace })
    const batch = await mkBatch('deal', [
      {
        entityId: dealA,
        plan: plan('Voltstack seed', { creator: 'dealBirth' }),
      },
      {
        entityId: dealB,
        plan: plan('Acewing A', {
          creator: 'dealBirth',
          alsoCreated: { 'company:acewing': ace },
        }),
      },
    ])
    expect(await question(batch)).toEqual({ total: 2, asked: 0, left: 2 })

    const pressed = await press(batch)
    expect(pressed).toEqual({
      status: 'queued',
      queued: 2,
      skipped: 0,
      running: 0,
    })
    expect(enqueued.map((e) => e.data.entityId).sort()).toEqual(
      [volt, ace].sort(),
    )
    expect(enqueued.every((e) => e.data.batchId === batch)).toBe(true)
  })
})

describe('the press and its answers', () => {
  it('skips and counts a sensitive company on a cloud route, and makes no call for it', async () => {
    await routeClassify()
    await Effect.runPromise(setEntitySensitiveProgram(ace, true))
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
      { entityId: ace, plan: plan('Acewing') },
    ])
    const pressed = await press(batch)
    expect(pressed).toEqual({
      status: 'queued',
      queued: 1,
      skipped: 1,
      running: 0,
    })
    expect(enqueued.map((e) => e.data)).toEqual([
      { entityId: volt, userId: USER, batchId: batch },
    ])
    expect(
      await db.select().from(aiRun).where(eq(aiRun.entityId, ace)),
    ).toEqual([])
  })

  it('stands the proposals under each space and the file’s name; Accept all files one group and leaves the other', async () => {
    await routeClassify()
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
      { entityId: ace, plan: plan('Acewing') },
    ])
    await press(batch)
    await work(model())

    const tags = await db
      .select({ payload: suggestion.payload })
      .from(suggestion)
      .where(eq(suggestion.entityId, volt))
    expect(tags.map((t) => readSpaceTagPayload(t.payload)?.origin)).toEqual([
      { kind: 'import', batchId: batch },
      { kind: 'import', batchId: batch },
    ])

    const rows = await Effect.runPromise(listInboxProgram({ record: null }))
    const byHead = heads(rows, batch)
    // A company proposed for two spaces has a row under each.
    expect(
      byHead
        .map((h) => [
          h.space.id,
          h.origin,
          h.groups.map((g) => g.key),
          h.groups.flatMap((g) => g.entries.map((e) => e.record.id)).sort(),
        ])
        .sort(),
    ).toEqual(
      [
        [energy, FILE, ['proposed'], [volt, ace].sort()],
        [aero, FILE, ['proposed'], [volt]],
      ].sort(),
    )
    // The row reads the model's reason first.
    expect(
      byHead.at(0)?.groups.at(0)?.entries.at(0)?.item.rationale?.split('\n')[0],
    ).toBe('Builds grid batteries.')
    // Not also on the record's own card; still in its Waiting count.
    expect(rows.some((r) => r.kind === 'suggestion' && r.id === volt)).toBe(
      false,
    )
    expect(
      (await Effect.runPromise(listOpenSuggestionTitlesProgram(volt, USER)))
        .count,
    ).toBe(2)

    // Accept all under Energy files that group and leaves Aerospace's.
    const energyHead = byHead.find((h) => h.space.id === energy)
    const ids =
      energyHead?.groups.flatMap((g) => g.entries.map((e) => e.item.id)) ?? []
    expect(ids).toHaveLength(2)
    const out = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'accept-group', ids },
        { id: USER, admin: false },
      ),
    )
    expect(out.ok).toBe(true)
    const inEnergy = await db
      .select({ entityId: entitySpace.entityId })
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, energy))
    expect(inEnergy.map((f) => f.entityId).sort()).toEqual(
      [filed, volt, ace].sort(),
    )
    const after = heads(
      await Effect.runPromise(listInboxProgram({ record: null })),
      batch,
    )
    expect(after.map((h) => h.space.id)).toEqual([aero])

    // Every company has been asked; filed since or not, the tally keeps them.
    expect(await question(batch)).toEqual({ total: 2, asked: 2, left: 0 })
    expect((await press(batch)).status).toBe('refused')
  })

  it('a second press asks only the companies not yet asked, and a run the cap parks leaves its company to ask', async () => {
    await routeClassify()
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
      { entityId: ace, plan: plan('Acewing') },
    ])
    await press(batch)
    await work(model(), [volt])
    // The cap is spent: Acewing's run stops before its call.
    await capAt(1)
    await work(model(), [ace])
    const parked = await db
      .select({ status: aiRun.status })
      .from(aiRun)
      .where(eq(aiRun.entityId, ace))
    expect(parked.map((r) => r.status)).toEqual(['failed'])
    expect(await question(batch)).toEqual({ total: 2, asked: 1, left: 1 })

    await db.delete(workspace).where(eq(workspace.id, 1))
    // The stub queue never works a job; empty it as the worker would have.
    enqueued.length = 0
    const again = await press(batch)
    expect(again).toEqual({
      status: 'queued',
      queued: 1,
      skipped: 0,
      running: 0,
    })
    expect(enqueued.map((e) => e.data.entityId)).toEqual([ace])
  })

  it('a company the question finds nothing for still counts as asked', async () => {
    await routeClassify()
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
    ])
    await press(batch)
    await work(answering(() => ({ spaces: [], reason: 'Nothing fits.' })))
    expect(await question(batch)).toEqual({ total: 1, asked: 1, left: 0 })
    expect(
      await db
        .select()
        .from(suggestion)
        .where(
          and(eq(suggestion.entityId, volt), eq(suggestion.kind, 'space_tag')),
        ),
    ).toEqual([])
  })

  it('a company every space is already offered is asked with no call', async () => {
    await routeClassify()
    // Every space in the tree, earlier tests' included.
    const every = await db.select({ id: space.entityId }).from(space)
    for (const { id: spaceId } of every)
      await Effect.runPromise(
        proposeProgram({
          entityId: volt,
          kind: 'space_tag',
          payload: { spaceId, label: 'A space' },
          rationale: 'Its own Suggest spaces.',
          refs: [],
          proposedBy: { type: 'user', id: USER },
        }),
      )
    const batch = await mkBatch('company', [
      { entityId: volt, plan: plan('Voltstack') },
    ])
    await press(batch)
    const silent = model()
    await work(silent)
    expect(silent.doGenerateCalls).toHaveLength(0)
    expect(await question(batch)).toEqual({ total: 1, asked: 1, left: 0 })
  })
})
