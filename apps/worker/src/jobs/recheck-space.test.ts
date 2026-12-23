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
  space,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { QUEUES } from '@spaces/core/queue/names'
import { setSpaceCriteriaProgram } from '@spaces/core/writes/entities/space'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { storeCredential } from '@spaces/core/writes/vault'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { enqueued } from '#web/test/queue-stub'
import {
  pressRecheckProgram,
  recheckOfferProgram,
  recheckSpaceProgram,
  recheckStatusOf,
} from '#web/lib/ai/recheck-space'
import { rejectProgram } from '#web/lib/ai/propose'
import { setAiRouteProgram } from '#web/lib/ai/route'
import { setEntitySensitiveProgram } from '#web/lib/ai/sensitivity-for'
import { listInboxProgram } from '#web/lib/inbox/queue'
import { JobPermanent } from '../run-job'
import { runRecheckSpace } from './recheck-space'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * The re-check end to end: the offer after a criteria change, the press,
 * the run over the companies once turned down, and its answers in Review.
 * Through an injected model (`MockLanguageModelV4`): the route, the
 * sensitivity read, the context, the run log and the suggestion rows are
 * real; nothing reaches a network.
 */

const USER = FIXTURE_ACTOR.id
const DECIDER = { type: 'user', id: USER } as const

type Answer = { belongs: boolean; confidence: number; reason: string }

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
              answerFor(
                JSON.stringify(options.prompt.filter((m) => m.role === 'user')),
              ),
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

const YES: Answer = {
  belongs: true,
  confidence: 0.8,
  reason: 'Builds grid-scale batteries.\nMore detail.',
}
const NO: Answer = { belongs: false, confidence: 0.7, reason: 'Software only.' }

async function routeClassify(sensitivity: 'normal' | 'sensitive' = 'normal') {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: `sk-ant-test-recheck-${sensitivity}`,
    meta: {},
    createdBy: USER,
  })
  await Effect.runPromise(
    setAiRouteProgram({
      lane: 'classify',
      sensitivity,
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )
}

async function mkEntity(kind: 'space' | 'company', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  return row.id
}

async function mkSpace(name: string, path: string, parentId: string | null) {
  const id = await mkEntity('space', name)
  const slug = path.split('.').at(-1) ?? path
  await db.insert(space).values({ entityId: id, parentId, slug, path })
  return id
}

const setCriteria = (spaceId: string, criteria: string) =>
  Effect.runPromise(setSpaceCriteriaProgram(USER, { id: spaceId, criteria }))

/** A space tag proposed for the company and rejected now. */
async function turnDown(companyId: string, spaceId: string) {
  const proposed = await Effect.runPromise(
    proposeProgram({
      entityId: companyId,
      kind: 'space_tag',
      payload: { spaceId, label: 'Energy / Storage' },
      rationale: 'An earlier read.',
      refs: [],
      proposedBy: { type: 'user', id: USER },
    }),
  )
  await Effect.runPromise(rejectProgram(proposed.id, DECIDER))
}

/** Postgres timestamps are microseconds; a line and a decision must not tie. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const offer = (spaceId: string) =>
  Effect.runPromise(recheckOfferProgram(spaceId))

const run = (spaceId: string, model: MockLanguageModelV4) =>
  Effect.runPromise(recheckSpaceProgram({ spaceId, userId: USER, model }))

const openTagsFor = (companyId: string) =>
  db
    .select()
    .from(suggestion)
    .where(
      and(
        eq(suggestion.entityId, companyId),
        eq(suggestion.kind, 'space_tag'),
        eq(suggestion.status, 'open'),
      ),
    )

let tag: string
let energy: string
let storage: string
let volt: string
let ledger: string

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(workspace).where(eq(workspace.id, 1))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  tag = Math.random().toString(36).slice(2, 8)
  energy = await mkSpace('Energy', `en_${tag}`, null)
  storage = await mkSpace('Storage', `en_${tag}.storage`, energy)
  volt = await mkEntity('company', `Voltstack ${tag}`)
  ledger = await mkEntity('company', `Ledgerly ${tag}`)
  await setCriteria(energy, 'Companies making or storing energy.')
  await setCriteria(storage, 'Batteries for the home.')
  await turnDown(volt, storage)
  await turnDown(ledger, storage)
  await tick()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('re-check — the offer', () => {
  it('a rejection under the live criteria is offered nothing; a change offers it', async () => {
    expect((await offer(storage)).count).toBe(0)
    const changed = await setCriteria(storage, 'Batteries for the grid.')
    expect(changed.changed).toBe(true)
    const after = await offer(storage)
    expect(after.count).toBe(2)
    expect(after.lineSince).not.toBeNull()
    expect(after.groups.mayNowBelong).toBe(0)
  })

  it('a typo fix offers the same; saving unchanged text changes nothing', async () => {
    expect(
      (await setCriteria(storage, 'Batteries for the homes.')).changed,
    ).toBe(true)
    expect((await offer(storage)).count).toBe(2)
    // The save the server fn answers `recheck: 0` for: nothing changed.
    expect(
      (await setCriteria(storage, '  Batteries for the homes.  ')).changed,
    ).toBe(false)
  })

  it('a filed company, or one with an open proposal, is not offered', async () => {
    await setCriteria(storage, 'Batteries for the grid.')
    await db
      .insert(entitySpace)
      .values({ entityId: volt, spaceId: storage, source: 'manual' })
    expect((await offer(storage)).count).toBe(1)
    await Effect.runPromise(
      proposeProgram({
        entityId: ledger,
        kind: 'space_tag',
        payload: { spaceId: storage, label: 'Energy / Storage' },
        rationale: 'A later read.',
        refs: [],
        proposedBy: { type: 'user', id: USER },
      }),
    )
    expect((await offer(storage)).count).toBe(0)
  })
})

describe('re-check — the press', () => {
  it('enqueues one job keyed on the space; a second press is already running', async () => {
    await routeClassify()
    await setCriteria(storage, 'Batteries for the grid.')
    expect(await Effect.runPromise(pressRecheckProgram(storage, USER))).toEqual(
      { status: 'queued', count: 2 },
    )
    expect(enqueued).toEqual([
      {
        name: QUEUES.recheckSpace,
        data: { spaceId: storage, userId: USER },
        options: { singletonKey: storage },
      },
    ])
    expect(await Effect.runPromise(pressRecheckProgram(storage, USER))).toEqual(
      { status: 'already-running' },
    )
  })

  it('with nobody to ask, or the lane unrouted, a press is refused', async () => {
    expect(
      (await Effect.runPromise(pressRecheckProgram(storage, USER))).status,
    ).toBe('refused')
    await setCriteria(storage, 'Batteries for the grid.')
    expect(
      (await Effect.runPromise(pressRecheckProgram(storage, USER))).status,
    ).toBe('refused')
    expect(enqueued).toEqual([])
  })
})

describe('re-check — the run', () => {
  it('a yes is a space tag under the space in Review; a no writes nothing', async () => {
    await routeClassify()
    await setCriteria(storage, 'Batteries for the grid.')
    const model = answering((asked) => (asked.includes('Voltstack') ? YES : NO))
    const result = await run(storage, model)
    expect(result).toMatchObject({ asked: 2, proposed: 1, skipped: 0 })
    expect(model.doGenerateCalls).toHaveLength(2)

    // The model was shown the path and the criteria down it.
    const system = JSON.stringify(model.doGenerateCalls.at(0)?.prompt.at(0))
    expect(system).toContain(`Energy / Storage`)
    expect(system).toContain('Companies making or storing energy.')
    expect(system).toContain('Batteries for the grid.')

    const tags = await openTagsFor(volt)
    expect(tags).toHaveLength(1)
    const payload = readSpaceTagPayload(tags.at(0)?.payload)
    const live = (await offer(storage)).lineSince
    expect(live).not.toBeNull()
    expect(payload).toMatchObject({
      spaceId: storage,
      confidence: 0.8,
      origin: { kind: 'recheck', spaceId: storage },
    })
    expect(payload?.origin?.lineId).toEqual(expect.any(String))
    expect(await openTagsFor(ledger)).toEqual([])

    // One run, one step per company, each naming it and the live line.
    const runRow = (
      await db.select().from(aiRun).where(eq(aiRun.entityId, storage))
    ).at(0)
    expect(runRow?.status).toBe('done')
    expect(runRow?.steps.map((s) => s.subject).sort()).toEqual(
      [volt, ledger].sort(),
    )
    expect(
      runRow?.steps.every((s) =>
        s.input_refs.includes(`line:${payload?.origin?.lineId ?? ''}`),
      ),
    ).toBe(true)

    // In Review: one head for the space, the company in May now belong.
    const rows = await Effect.runPromise(listInboxProgram({ record: null }))
    const head = rows.find((r) => r.kind === 'space_answers')
    expect(head).toMatchObject({
      kind: 'space_answers',
      space: { id: storage, path: 'Energy / Storage' },
      origin: 'Re-check',
    })
    if (head?.kind === 'space_answers') {
      expect(head.groups.map((g) => g.label)).toEqual(['May now belong'])
      expect(head.groups.at(0)?.entries.map((e) => e.record.id)).toEqual([volt])
    }
    expect(
      rows.some((r) => r.kind === 'suggestion' && r.record.id === volt),
    ).toBe(false)
    // The offer now leaves both out, and counts the answer waiting.
    expect(await offer(storage)).toMatchObject({
      count: 0,
      groups: { mayNowBelong: 1 },
    })
  })

  it('a declined company is not asked again until the criteria next change', async () => {
    await routeClassify()
    await setCriteria(storage, 'Batteries for the grid.')
    const first = answering(() => NO)
    expect(await run(storage, first)).toMatchObject({ asked: 2, proposed: 0 })
    expect((await offer(storage)).count).toBe(0)

    const second = answering(() => NO)
    expect(await run(storage, second)).toMatchObject({ runId: null, asked: 0 })
    expect(second.doGenerateCalls).toHaveLength(0)
    expect(
      (await Effect.runPromise(pressRecheckProgram(storage, USER))).status,
    ).toBe('refused')

    await tick()
    await setCriteria(storage, 'Batteries for the grid, at scale.')
    expect((await offer(storage)).count).toBe(2)
    const third = answering(() => NO)
    expect(await run(storage, third)).toMatchObject({ asked: 2 })
    expect(third.doGenerateCalls).toHaveLength(2)
  })

  it('a sensitive company on a cloud route is skipped and counted, never sent', async () => {
    await routeClassify('normal')
    await routeClassify('sensitive')
    await Effect.runPromise(setEntitySensitiveProgram(ledger, true))
    await setCriteria(storage, 'Batteries for the grid.')
    const model = answering((asked) => {
      if (asked.includes('Ledgerly')) throw new Error('sent a sensitive record')
      return YES
    })
    const result = await run(storage, model)
    expect(result).toMatchObject({ asked: 1, proposed: 1, skipped: 1 })
    expect(model.doGenerateCalls).toHaveLength(1)

    // The finish toast's numbers, read the way the page reads them.
    const runRow = (
      await db.select().from(aiRun).where(eq(aiRun.entityId, storage))
    ).at(0)
    if (!runRow) throw new Error('no run')
    const status = recheckStatusOf(
      [
        {
          state: 'completed',
          output: null,
          createdOn: new Date(runRow.startedAt.getTime() - 1),
        },
      ],
      runRow,
    )
    expect(status).toMatchObject({ state: 'done', proposed: 1, skipped: 1 })
    // A skipped company was not asked, so it stays in the offer.
    expect((await offer(storage)).count).toBe(1)
  })

  it('fails permanently through the job when the space is gone', async () => {
    const exit = await Effect.runPromise(
      Effect.result(
        runRecheckSpace(
          { spaceId: '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11', userId: USER },
          { model: answering(() => NO) },
        ),
      ),
    )
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      expect(exit.failure).toBeInstanceOf(JobPermanent)
      expect(exit.failure.reason).toBe('That space is gone')
    }
  })
})
