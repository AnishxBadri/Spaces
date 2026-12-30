import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  company,
  standingLine,
  credential,
  entity,
  entitySpace,
  objectDef,
  space,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { readSpaceUntagPayload } from '@spaces/core/ai/space-untag'
import { QUEUES } from '@spaces/core/queue/names'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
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
import { acceptProgram, rejectProgram } from '#web/lib/ai/propose'
import { setAiRouteProgram } from '#web/lib/ai/route'
import { setEntitySensitiveProgram } from '#web/lib/ai/sensitivity-for'
import { listInboxProgram } from '#web/lib/inbox/queue'
import { JobPermanent } from '../run-job'
import { runRecheckSpace } from './recheck-space'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * The re-check end to end: the offer after a criteria change, the press,
 * the run over the records it asks, the app's own filings it rewrites and
 * the cards it leaves in Review.
 * Through an injected model (`MockLanguageModelV4`): the route, the
 * sensitivity read, the context, the run log and the suggestion rows are
 * real; nothing reaches a network.
 */

const USER = FIXTURE_ACTOR.id
const DECIDER = { type: 'user', id: USER } as const

type Answer = { belongs: boolean; confidence: number; reason: string }

/**
 * The decision's wire form of an answer: for a company, asked where it
 * stands, `does` or `no`; for any other record, yes or no.
 */
const wire = (asked: string, { belongs, ...rest }: Answer) => ({
  pick: asked.includes('Where does') ? (belongs ? 'does' : 'no') : belongs,
  ...rest,
})

/** A model answering each call from the record its question names. */
function answering(answerFor: (asked: string) => Answer) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      return Promise.resolve({
        content: [
          { type: 'text', text: JSON.stringify(wire(asked, answerFor(asked))) },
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
      })
    },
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

async function mkEntity(kind: 'space' | 'company' | 'person', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  return row.id
}

/** A company with a description: what a re-check reads of it. */
async function mkCompany(name: string, description = `${name} makes things.`) {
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
      .values({ kind: 'company', canonicalName: name, objectId })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  await Effect.runPromise(
    setValuesEffect({
      entityId: row.id,
      patch: { description },
      actor: { type: 'user', id: USER },
    }),
  )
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
  volt = await mkCompany(`Voltstack ${tag}`)
  ledger = await mkCompany(`Ledgerly ${tag}`)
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

  it('a filed company is asked once, the other way; one with an open proposal is not offered', async () => {
    await setCriteria(storage, 'Batteries for the grid.')
    await db
      .insert(entitySpace)
      .values({ entityId: volt, spaceId: storage, source: 'manual' })
    // Volt is asked whether it still belongs, not whether it belongs now.
    expect((await offer(storage)).count).toBe(2)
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
    expect((await offer(storage)).count).toBe(1)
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
  it('a turned-down company that fits now is placed at once; one that does not stays out', async () => {
    await routeClassify()
    await setCriteria(storage, 'Batteries for the grid.')
    const model = answering((asked) => (asked.includes('Voltstack') ? YES : NO))
    const result = await run(storage, model)
    expect(result).toMatchObject({
      asked: 2,
      added: 1,
      removed: 0,
      proposed: 0,
      skipped: 0,
    })
    expect(model.doGenerateCalls).toHaveLength(2)

    // The model was shown the path and the criteria down it.
    const system = JSON.stringify(model.doGenerateCalls.at(0)?.prompt.at(0))
    expect(system).toContain(`Energy / Storage`)
    expect(system).toContain('Companies making or storing energy.')
    expect(system).toContain('Batteries for the grid.')

    // The app's own row, naming the live line and the run; no card.
    const lineId = (
      await db
        .select({ id: standingLine.id })
        .from(standingLine)
        .where(
          and(eq(standingLine.spaceId, storage), isNull(standingLine.endedAt)),
        )
    ).at(0)?.id
    expect(lineId).toEqual(expect.any(String))
    const rows = await db
      .select()
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, storage))
    expect(rows).toEqual([
      expect.objectContaining({
        entityId: volt,
        source: 'ai',
        createdBy: null,
        strength: 'does',
        confidence: 0.8,
        reason: expect.objectContaining({ lineId, batchId: result.runId }),
      }),
    ])
    expect(await openTagsFor(volt)).toEqual([])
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
      runRow?.steps.every((s) => s.input_refs.includes(`line:${lineId ?? ''}`)),
    ).toBe(true)

    // Nothing waits in Review for the space, and nobody is left to ask.
    const inbox = await Effect.runPromise(listInboxProgram({ record: null }))
    expect(
      inbox.some((r) => r.kind === 'space_answers' && r.space.id === storage),
    ).toBe(false)
    expect(await offer(storage)).toMatchObject({
      count: 0,
      groups: { mayNowBelong: 0, mayNoLongerBelong: 0 },
    })
  })

  it('a turned-down record that is not a company is still a card in May now belong', async () => {
    await routeClassify()
    const ada = await mkEntity('person', `Ada Grid ${tag}`)
    await turnDown(ada, storage)
    await tick()
    await setCriteria(storage, 'Batteries for the grid.')
    const model = answering((asked) => (asked.includes('Ada Grid') ? YES : NO))
    expect(await run(storage, model)).toMatchObject({
      asked: 3,
      added: 0,
      proposed: 1,
    })
    const tags = await openTagsFor(ada)
    expect(tags).toHaveLength(1)
    expect(readSpaceTagPayload(tags.at(0)?.payload)).toMatchObject({
      spaceId: storage,
      confidence: 0.8,
      origin: { kind: 'recheck', spaceId: storage },
    })
    const rows = await Effect.runPromise(listInboxProgram({ record: null }))
    const head = rows.find(
      (r) => r.kind === 'space_answers' && r.space.id === storage,
    )
    expect(head).toMatchObject({
      kind: 'space_answers',
      space: { id: storage, path: 'Energy / Storage' },
      origin: 'Re-check',
    })
    if (head?.kind === 'space_answers') {
      expect(head.groups.map((g) => g.label)).toEqual(['May now belong'])
      expect(head.groups.at(0)?.entries.map((e) => e.record.id)).toEqual([ada])
    }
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
    expect(result).toMatchObject({
      asked: 1,
      added: 1,
      proposed: 0,
      skipped: 1,
    })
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
    expect(status).toMatchObject({
      state: 'done',
      added: 1,
      removed: 0,
      proposed: 0,
      skipped: 1,
    })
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

describe('re-check — what no longer belongs', () => {
  let solar: string
  let paper: string
  let placed: string
  let below: string

  /**
   * Three companies filed directly in Storage, and one filed only below it:
   * two pins (by hand, by a person's accepted tag) and one app placement.
   */
  async function fileHere() {
    solar = await mkCompany(`Sunvault ${tag}`)
    paper = await mkCompany(`Paperwork ${tag}`)
    placed = await mkCompany(`Appcell ${tag}`)
    below = await mkCompany(`Deepcell ${tag}`)
    const grid = await mkSpace('Grid', `en_${tag}.storage.grid`, storage)
    await db.insert(entitySpace).values([
      { entityId: solar, spaceId: storage, source: 'manual', createdBy: USER },
      {
        entityId: paper,
        spaceId: storage,
        source: 'ai',
        confidence: 0.6,
        createdBy: USER,
      },
      {
        entityId: placed,
        spaceId: storage,
        source: 'ai',
        strength: 'does',
        confidence: 0.6,
      },
      { entityId: below, spaceId: grid, source: 'manual', createdBy: USER },
    ])
  }

  const openRemovals = () =>
    db
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'space_untag'),
          eq(suggestion.status, 'open'),
          sql`${suggestion.payload} ->> 'spaceId' = ${storage}`,
        ),
      )

  const filed = async () =>
    (
      await db
        .select({ entityId: entitySpace.entityId })
        .from(entitySpace)
        .where(eq(entitySpace.spaceId, storage))
    )
      .map((f) => f.entityId)
      .sort()

  /** Says no to Paperwork and Appcell and yes to everyone else. */
  const narrowed = () =>
    answering((asked) =>
      asked.includes('The company: Paperwork') ||
      asked.includes('The company: Appcell')
        ? NO
        : YES,
    )

  it('narrowed criteria take out the app’s own filing and put a pin under May no longer belong', async () => {
    await routeClassify()
    await fileHere()
    await tick()
    await setCriteria(storage, 'Batteries for the grid.')
    // Two turned down, three filed directly; the subspace's company is not here.
    expect((await offer(storage)).count).toBe(5)

    const model = narrowed()
    const result = await run(storage, model)
    expect(result).toMatchObject({
      asked: 5,
      added: 2,
      removed: 1,
      proposed: 1,
      skipped: 0,
    })
    const asked = JSON.stringify(model.doGenerateCalls.map((c) => c.prompt))
    expect(asked).not.toContain('Deepcell')
    expect(asked).toContain('A person filed the company in this space.')
    expect(asked).toContain(`Where does Paperwork ${tag} stand with`)

    // The app's row went with no card; both pins stand, one questioned.
    expect(await filed()).toEqual([solar, paper, volt, ledger].sort())
    const removals = await openRemovals()
    expect(removals.map((r) => r.entityId)).toEqual([paper])
    const payload = readSpaceUntagPayload(removals.at(0)?.payload)
    expect(payload).toMatchObject({
      spaceId: storage,
      label: 'Energy / Storage',
      confidence: 0.7,
      origin: { kind: 'recheck', spaceId: storage },
    })
    expect(payload?.origin.lineId).toEqual(expect.any(String))
    expect(removals.at(0)?.rationale?.split('\n').at(0)).toBe('Software only.')

    // Each filed company's step says which question it was asked.
    const runRow = (
      await db.select().from(aiRun).where(eq(aiRun.entityId, storage))
    ).at(0)
    const still = runRow?.steps.filter((s) => s.question === 'still')
    expect(still?.map((s) => s.subject).sort()).toEqual(
      [solar, paper, placed].sort(),
    )

    const rows = await Effect.runPromise(listInboxProgram({ record: null }))
    const head = rows.find(
      (r) => r.kind === 'space_answers' && r.space.id === storage,
    )
    if (head?.kind !== 'space_answers') throw new Error('no head')
    expect(head.groups.map((g) => g.label)).toEqual(['May no longer belong'])
    expect(head.groups.at(0)?.entries.map((e) => e.record.id)).toEqual([paper])
    expect(await offer(storage)).toMatchObject({
      count: 0,
      groups: { mayNowBelong: 0, mayNoLongerBelong: 1 },
    })
  })

  it('Remove from space removes the filing; Keep leaves it and is not asked again', async () => {
    await routeClassify()
    await fileHere()
    await tick()
    await setCriteria(storage, 'Batteries for the grid.')
    await run(storage, narrowed())
    const removal = (await openRemovals()).at(0)
    if (!removal) throw new Error('no removal')

    await Effect.runPromise(rejectProgram(removal.id, DECIDER))
    expect(await filed()).toEqual([solar, paper, volt, ledger].sort())
    const again = narrowed()
    expect(await run(storage, again)).toMatchObject({ runId: null, asked: 0 })
    expect(again.doGenerateCalls).toHaveLength(0)
    expect(await openRemovals()).toEqual([])

    // The next change lifts the Keep: Paperwork is asked, and proposed, again.
    await tick()
    await setCriteria(storage, 'Batteries for the grid, at scale.')
    await run(storage, narrowed())
    const next = (await openRemovals()).at(0)
    if (!next) throw new Error('no second removal')
    await Effect.runPromise(acceptProgram(next.id, DECIDER))
    expect(await filed()).toEqual([solar, volt, ledger].sort())
  })

  it('a yes keeps every filing, and none is asked again until the criteria change', async () => {
    await routeClassify()
    await fileHere()
    await tick()
    await setCriteria(storage, 'Batteries for the grid.')
    await run(
      storage,
      answering(() => YES),
    )
    expect(await openRemovals()).toEqual([])
    expect((await offer(storage)).count).toBe(0)
    await tick()
    await setCriteria(storage, 'Batteries for the grid, at scale.')
    // Every company filed directly is asked again: the three filed before,
    // and the two the last run placed.
    expect((await offer(storage)).count).toBe(5)
  })

  it('a space with its criteria cleared asks nothing of its filings', async () => {
    await fileHere()
    await tick()
    await setCriteria(storage, '')
    expect((await offer(storage)).count).toBe(2)
  })
})
