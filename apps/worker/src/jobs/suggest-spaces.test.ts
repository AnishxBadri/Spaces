import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  activity,
  aiRoute,
  credential,
  entity,
  entitySpace,
  space,
  standingLine,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { resolveRefsProgram } from '@spaces/core/writes/context/names'
import { QUEUES } from '@spaces/core/queue/names'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { enqueued } from '#web/test/queue-stub'
import { storeCredential } from '@spaces/core/writes/vault'
import {
  pressSuggestSpacesProgram,
  suggestSpacesMessage,
  suggestSpacesProgram,
  suggestSpacesStatusProgram,
} from '#web/lib/ai/suggest-spaces'
import { acceptProgram, rejectProgram } from '#web/lib/ai/propose'
import { runDetailProgram } from '#web/lib/ai/usage'
import { isLaneRoutedProgram, setAiRouteProgram } from '#web/lib/ai/route'
import { setEntitySensitiveProgram } from '#web/lib/ai/sensitivity-for'
import { JobPermanent } from '../run-job'
import { runSuggestSpaces } from './suggest-spaces'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * The lane end to end: the press, the walk, the inbox decision.
 * Beside the worker because it runs the job, as kind classify's test does.
 * Through an injected model (`MockLanguageModelV4`): the route, the
 * sensitivity read, the context assembly, the suggestion rows, the accept
 * and the reject are all real; nothing reaches a network.
 */

const USER = FIXTURE_ACTOR.id
const DECIDER = { type: 'user', id: USER } as const

type Answer = {
  spaces: Array<{ spaceId: string; confidence: number }>
  reason: string
}

const NONE: Answer = { spaces: [], reason: 'Nothing here fits.' }

/** The decision's wire form of an answer: each space id as a pick. */
const wire = ({ spaces, reason }: Answer) => ({
  picks: spaces.map(({ spaceId, confidence }) => ({
    pick: spaceId,
    confidence,
  })),
  reason,
})

/** A model that answers each call from its user part: the level's question. */
function walkModel(answerFor: (asked: string) => Answer) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: (options) =>
      Promise.resolve({
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              wire(
                answerFor(
                  JSON.stringify(
                    options.prompt.filter((m) => m.role === 'user'),
                  ),
                ),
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

const mockModel = (answer: Answer) => walkModel(() => answer)

/**
 * A model answering by level: the first entry whose id is among a call's
 * options names that call's answer. Each level's options are ids no other
 * level lists, so one id picks out one level.
 */
const byLevel = (levels: Array<[string, Answer]>) =>
  walkModel((asked) => levels.find(([id]) => asked.includes(id))?.[1] ?? NONE)

/** The user part of every call the model was handed, in order. */
const askedOf = (model: MockLanguageModelV4) =>
  model.doGenerateCalls.map((c) =>
    JSON.stringify(c.prompt.filter((m) => m.role === 'user')),
  )

const pick = (spaceId: string, confidence: number) => ({ spaceId, confidence })

async function routeClassify(sensitivity: 'normal' | 'sensitive' = 'normal') {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: `sk-ant-test-spaces-${sensitivity}`,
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

/** A criteria line written at a given instant; tests build the fixture directly. */
const mkCriteria = (spaceId: string, text: string, createdAt: Date) =>
  db.insert(standingLine).values({ kind: 'criteria', spaceId, text, createdAt })

const runWith = (entityId: string, model: MockLanguageModelV4) =>
  Effect.runPromise(
    suggestSpacesProgram({ entityId, userId: USER, model }),
  ).then((result) => ({ result, model }))

const run = (entityId: string, levels: Array<[string, Answer]>) =>
  runWith(entityId, byLevel(levels))

const proposed = (result: { suggestions: Array<{ payload: unknown }> }) =>
  result.suggestions.map((s) => readSpaceTagPayload(s.payload))

const spaceTagsOf = (entityId: string) =>
  db
    .select()
    .from(suggestion)
    .where(
      and(eq(suggestion.entityId, entityId), eq(suggestion.kind, 'space_tag')),
    )

const tagsOf = (entityId: string) =>
  db.select().from(entitySpace).where(eq(entitySpace.entityId, entityId))

let tag: string
let energy: string
let storage: string
let grid: string
let aero: string
let company: string

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(workspace).where(eq(workspace.id, 1))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  tag = Math.random().toString(36).slice(2, 8)
  energy = await mkSpace('Energy', `en_${tag}`, null)
  storage = await mkSpace('Storage', `en_${tag}.storage`, energy)
  grid = await mkSpace('Grid batteries', `en_${tag}.storage.grid`, storage)
  aero = await mkSpace('Aerospace', `aero_${tag}`, null)
  company = await mkEntity('company', `Voltstack ${tag}`)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Energy › Storage › Grid batteries, each level picked. */
const downToGrid = (top: Answer): Array<[string, Answer]> => [
  [energy, top],
  [storage, { spaces: [pick(storage, 0.9)], reason: 'Storage.' }],
  [grid, { spaces: [pick(grid, 0.82)], reason: 'Grid-scale batteries.' }],
]

describe('suggest spaces — the walk', () => {
  it('two top-level picks: both branches are walked and each yields one proposal', async () => {
    await routeClassify()
    const launch = await mkSpace('Launch', `aero_${tag}.launch`, aero)
    const { result, model } = await run(company, [
      ...downToGrid({
        spaces: [pick(energy, 0.9), pick(aero, 0.7)],
        reason: 'Batteries for satellites.',
      }),
      [launch, { spaces: [pick(launch, 0.6)], reason: 'Launch hardware.' }],
    ])
    // Top, Energy, Storage, Aerospace; the leaves end their branches unasked.
    expect(model.doGenerateCalls).toHaveLength(4)
    expect(result.skipped).toBeNull()
    expect(proposed(result)).toEqual([
      {
        spaceId: grid,
        label: 'Energy / Storage / Grid batteries',
        confidence: 0.82,
      },
      { spaceId: launch, label: 'Aerospace / Launch', confidence: 0.6 },
    ])
    for (const r of await spaceTagsOf(company)) expect(r.status).toBe('open')
    // Nothing is tagged until a person accepts.
    expect(await tagsOf(company)).toEqual([])
  })

  it('reads the fund’s memory, cited as Memory, and never the presser’s own', async () => {
    await routeClassify()
    await db.insert(standingLine).values([
      { kind: 'guidance', text: `FUND ${tag}: hardware is fine.` },
      { kind: 'guidance', userId: USER, text: `MINE ${tag}: no hardware.` },
    ])
    const { result, model } = await run(
      company,
      downToGrid({ spaces: [pick(energy, 0.9)], reason: 'Energy.' }),
    )
    const prompts = model.doGenerateCalls.map((c) => JSON.stringify(c.prompt))
    for (const prompt of prompts) {
      expect(prompt).toContain(
        `Memory · the fund: FUND ${tag}: hardware is fine.`,
      )
      expect(prompt).not.toContain(`MINE ${tag}`)
    }
    const refs = result.suggestions.at(0)?.refs ?? []
    const labels = (await Effect.runPromise(resolveRefsProgram(refs))).map(
      (r) => r.label,
    )
    expect(labels).toContain('Memory · the fund')
    expect(labels).not.toContain('Memory · yours')
  })

  it('the run on the Usage page links to both proposals it wrote', async () => {
    await routeClassify()
    const launch = await mkSpace('Launch', `aero_${tag}.launch`, aero)
    const { result } = await run(company, [
      ...downToGrid({
        spaces: [pick(energy, 0.9), pick(aero, 0.7)],
        reason: 'Batteries for satellites.',
      }),
      [launch, { spaces: [pick(launch, 0.6)], reason: 'Launch hardware.' }],
    ])
    expect(result.suggestions).toHaveLength(2)
    const runId = result.suggestions.at(0)?.runId
    if (runId === null || runId === undefined) throw new Error('no run')

    const detail = await Effect.runPromise(runDetailProgram(runId))

    expect(detail?.steps).toHaveLength(4)
    expect(detail?.suggestions.map((s) => s.id).sort()).toEqual(
      result.suggestions.map((s) => s.id).sort(),
    )
  })

  it('no call lists the whole tree: each asks over one level', async () => {
    await routeClassify()
    const { model } = await run(
      company,
      downToGrid({ spaces: [pick(energy, 0.9)], reason: 'Energy.' }),
    )
    const asked = askedOf(model)
    expect(asked).toHaveLength(3)
    for (const text of asked)
      expect(
        [energy, storage, grid].filter((id) => text.includes(id)),
      ).toHaveLength(1)
    expect(asked[0]).toContain(aero)
    expect(asked[1]).not.toContain(aero)
  })

  it('stays here proposes the parent; the rationale names the branch, the reason, the dropped line', async () => {
    await routeClassify()
    const ghost = '00000000-0000-4000-8000-000000000000'
    const { result, model } = await run(company, [
      [
        energy,
        { spaces: [pick(energy, 0.8), pick(ghost, 0.9)], reason: 'Energy.' },
      ],
      [
        storage,
        {
          spaces: [pick('stays here', 0.7)],
          reason: 'A utility, not a storage maker.',
        },
      ],
    ])
    expect(model.doGenerateCalls).toHaveLength(2)
    expect(askedOf(model)[1]).toContain('stays here — Energy itself')
    expect(proposed(result)).toEqual([
      { spaceId: energy, label: 'Energy', confidence: 0.7 },
    ])
    expect(result.suggestions[0].rationale).toBe(
      [
        `Read from Voltstack ${tag}’s record, level by level: Energy.`,
        'A utility, not a storage maker.',
        `Dropped 1 answer: "${ghost}" is not among the spaces asked.`,
        'Accepting tags the record into the space; nothing else runs.',
      ].join('\n'),
    )
  })

  it('the deepest pick is proposed, at the lowest confidence on its branch', async () => {
    await routeClassify()
    const { result } = await run(company, [
      [energy, { spaces: [pick(energy, 0.9)], reason: 'a' }],
      [storage, { spaces: [pick(storage, 0.5)], reason: 'b' }],
      [grid, { spaces: [pick(grid, 0.8)], reason: 'Grid batteries.' }],
    ])
    expect(proposed(result)).toEqual([
      {
        spaceId: grid,
        label: 'Energy / Storage / Grid batteries',
        confidence: 0.5,
      },
    ])
    expect(result.suggestions[0].rationale).toContain(
      'level by level: Energy › Storage › Grid batteries.',
    )
  })

  it('a sixth proposal is dropped, and a thirteenth call is never made', async () => {
    await routeClassify()
    // Three roots of three children of one grandchild: a full walk is
    // 1 + 3 + 9 = 13 calls and nine branches.
    const levels: Array<[string, Answer]> = []
    const roots: Array<string> = []
    const leaves: Array<Array<string>> = []
    const conf = [
      [0.95, 0.9, 0.85],
      [0.8, 0.75, 0.7],
      [0.65, 0.6, 0.55],
    ]
    for (const [i, rowConf] of conf.entries()) {
      const root = await mkSpace(
        `Root ${String(i)}`,
        `r${String(i)}_${tag}`,
        null,
      )
      roots.push(root)
      const kids: Array<string> = []
      const ends: Array<string> = []
      for (const j of rowConf.keys()) {
        const path = `r${String(i)}_${tag}.c${String(j)}`
        const kid = await mkSpace(`Child ${String(i)}${String(j)}`, path, root)
        const leaf = await mkSpace(
          `Leaf ${String(i)}${String(j)}`,
          `${path}.g`,
          kid,
        )
        kids.push(kid)
        ends.push(leaf)
        levels.push([leaf, { spaces: [pick(leaf, 1)], reason: 'Leaf.' }])
      }
      leaves.push(ends)
      levels.push([
        kids[0],
        {
          spaces: kids.map((k, j) => pick(k, rowConf[j])),
          reason: 'Children.',
        },
      ])
    }
    levels.push([
      roots[0],
      { spaces: roots.map((r) => pick(r, 1)), reason: 'Roots.' },
    ])
    const { result, model } = await run(company, levels)
    expect(model.doGenerateCalls).toHaveLength(12)
    expect(proposed(result).map((p) => p?.spaceId)).toEqual([
      leaves[0][0],
      leaves[0][1],
      leaves[0][2],
      leaves[1][0],
      leaves[1][1],
    ])
    expect(proposed(result).map((p) => p?.confidence)).toEqual([
      0.95, 0.9, 0.85, 0.8, 0.75,
    ])
    expect(
      result.dropped.filter((d) => d.why.endsWith('is past the first 5')),
    ).toHaveLength(4)
  })

  it('a carried inner space is walked through and its child is proposed', async () => {
    await routeClassify()
    await db
      .insert(entitySpace)
      .values({ entityId: company, spaceId: storage, source: 'manual' })
    const { result, model } = await run(
      company,
      downToGrid({ spaces: [pick(energy, 0.9)], reason: 'Energy.' }),
    )
    expect(model.doGenerateCalls).toHaveLength(3)
    expect(proposed(result).map((p) => p?.spaceId)).toEqual([grid])
  })

  it('a space rejected before its criteria changed is offered again; one rejected after is not', async () => {
    await routeClassify()
    const bio = await mkSpace('Biotech', `bio_${tag}`, null)
    await mkCriteria(bio, 'Drug discovery.', new Date(Date.now() - 3_600_000))
    const first = await run(company, [
      [energy, { spaces: [pick(aero, 0.6), pick(bio, 0.5)], reason: 'x' }],
    ])
    for (const s of first.result.suggestions)
      await Effect.runPromise(rejectProgram(s.id, DECIDER))
    const decided = await spaceTagsOf(company)
    const aeroRejectedAt = decided.find(
      (r) => readSpaceTagPayload(r.payload)?.spaceId === aero,
    )?.decidedAt
    if (!aeroRejectedAt) throw new Error('aero was not rejected')
    // Aerospace's criteria are written after its rejection; Biotech's stand.
    await mkCriteria(
      aero,
      'Launch and satellites.',
      new Date(aeroRejectedAt.getTime() + 1000),
    )

    const second = await run(company, [
      [energy, { spaces: [pick(aero, 0.9), pick(bio, 0.9)], reason: 'y' }],
    ])
    const asked = askedOf(second.model)[0]
    expect(asked).toContain(aero)
    expect(asked).not.toContain(bio)
    expect(proposed(second.result).map((p) => p?.spaceId)).toEqual([aero])
    expect(second.result.dropped).toEqual([
      { spaceId: bio, why: 'Biotech was already proposed (rejected)' },
    ])
  })

  it('an option with no criteria shows its children’s names; one with criteria shows them, cut', async () => {
    await routeClassify()
    await mkCriteria(aero, `Aerospace ${'x'.repeat(300)}`, new Date())
    const { model } = await run(company, [])
    const asked = askedOf(model)[0]
    expect(asked).toContain(`${energy} — Energy\\n  Contains: Storage`)
    expect(asked).toContain(`Criteria: Aerospace ${'x'.repeat(189)}…`)
    expect(asked).not.toContain('x'.repeat(191))
  })

  it('a top-level space with no children is proposed itself', async () => {
    await routeClassify()
    const { result, model } = await run(company, [
      [energy, { spaces: [pick(aero, 0.7)], reason: 'Satellites.' }],
    ])
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(proposed(result)).toEqual([
      { spaceId: aero, label: 'Aerospace', confidence: 0.7 },
    ])
  })

  it('with nothing proposable read it writes nothing, and does not raise', async () => {
    await routeClassify()
    const { result } = await run(company, [
      [energy, { spaces: [pick('not-a-space', 1)], reason: 'x' }],
    ])
    expect(result.suggestions).toEqual([])
    expect(result.skipped).toContain('Dropped 1 answer')
    expect(await spaceTagsOf(company)).toEqual([])
  })
})

describe('suggest spaces — the decision', () => {
  it('accepting writes entity_space with source ai, the confidence and the accepter — through the one insert', async () => {
    await routeClassify()
    const { result } = await run(
      company,
      downToGrid({
        spaces: [pick(energy, 0.9), pick(aero, 0.3)],
        reason: 'Batteries.',
      }),
    )
    const byspace = new Map(
      result.suggestions.map((s) => [
        readSpaceTagPayload(s.payload)?.spaceId,
        s.id,
      ]),
    )
    const gridId = byspace.get(grid)
    const aeroId = byspace.get(aero)
    if (!gridId || !aeroId) throw new Error('missing proposals')

    const accepted = await Effect.runPromise(acceptProgram(gridId, DECIDER))
    expect(accepted).toMatchObject({
      kind: 'space_tag',
      spaceId: grid,
      tagged: true,
    })
    await Effect.runPromise(rejectProgram(aeroId, DECIDER))

    const tags = await tagsOf(company)
    expect(tags).toHaveLength(1)
    const gridTag = tags.find((t) => t.spaceId === grid)
    expect(gridTag?.source).toBe('manual')
    expect(gridTag?.confidence).toBeCloseTo(0.82)
    expect(gridTag?.createdBy).toBe(USER)

    const logged = await db
      .select()
      .from(activity)
      .where(
        and(
          eq(activity.subjectEntityId, company),
          eq(activity.verb, 'space.tagged'),
        ),
      )
    expect(logged).toHaveLength(1)
    expect(logged.every((a) => a.actorId === USER)).toBe(true)
  })

  it('a space accepted after a hand tag keeps the hand tag and closes the suggestion', async () => {
    await routeClassify()
    const { result } = await run(
      company,
      downToGrid({ spaces: [pick(energy, 0.9)], reason: 'x' }),
    )
    await db
      .insert(entitySpace)
      .values({ entityId: company, spaceId: grid, source: 'manual' })
    const accepted = await Effect.runPromise(
      acceptProgram(result.suggestions[0].id, DECIDER),
    )
    expect(accepted).toMatchObject({ kind: 'space_tag', tagged: false })
    const tags = await tagsOf(company)
    expect(tags).toHaveLength(1)
    expect(tags[0].source).toBe('manual')
  })

  it('a space tag is accepted whole, never by field', async () => {
    await routeClassify()
    const { result } = await run(
      company,
      downToGrid({ spaces: [pick(energy, 0.9)], reason: 'x' }),
    )
    const refused = await Effect.runPromise(
      Effect.result(acceptProgram(result.suggestions[0].id, DECIDER, ['x'])),
    )
    expect(refused._tag).toBe('Failure')
  })
})

describe('suggest spaces — the press', () => {
  it('with the classify lane unrouted the gate is closed and a press is refused', async () => {
    expect(
      await Effect.runPromise(isLaneRoutedProgram('classify', USER)),
    ).toEqual({ normal: false, sensitive: false })
    const pressed = await Effect.runPromise(
      pressSuggestSpacesProgram(company, USER),
    )
    expect(pressed.status).toBe('refused')
    expect(enqueued).toEqual([])
  })

  it('routed, a company’s press enqueues one filing-chain job keyed on it; a second press is already running', async () => {
    await routeClassify()
    expect(
      await Effect.runPromise(isLaneRoutedProgram('classify', USER)),
    ).toMatchObject({ normal: true })
    expect(
      await Effect.runPromise(pressSuggestSpacesProgram(company, USER)),
    ).toEqual({ status: 'queued' })
    expect(enqueued).toEqual([
      {
        name: QUEUES.placeEntity,
        data: { entityId: company, userId: USER },
        options: { singletonKey: company },
      },
    ])
    expect(
      await Effect.runPromise(pressSuggestSpacesProgram(company, USER)),
    ).toEqual({ status: 'already-running' })
    expect(
      await Effect.runPromise(suggestSpacesStatusProgram(company)),
    ).toEqual({ state: 'running' })
  })

  it('a record under a sensitive space on a cloud-routed lane is refused, naming the space', async () => {
    await routeClassify('normal')
    await routeClassify('sensitive')
    await db
      .insert(entitySpace)
      .values({ entityId: company, spaceId: grid, source: 'manual' })
    await Effect.runPromise(setEntitySensitiveProgram(energy, true))

    const pressed = await Effect.runPromise(
      pressSuggestSpacesProgram(company, USER),
    )
    expect(pressed.status).toBe('refused')
    expect(pressed.status === 'refused' ? pressed.message : '').toContain(
      'Energy',
    )
    expect(enqueued).toEqual([])

    // And the run itself refuses the same way, before any model call.
    const model = mockModel({
      spaces: [{ spaceId: aero, confidence: 1 }],
      reason: 'x',
    })
    const ran = await Effect.runPromise(
      Effect.result(
        suggestSpacesProgram({ entityId: company, userId: USER, model }),
      ),
    )
    expect(ran._tag).toBe('Failure')
    if (ran._tag === 'Failure') {
      expect(ran.failure._tag).toBe('SensitiveRouteRefused')
      expect(suggestSpacesMessage(ran.failure)).toContain(
        'inherited from Energy',
      )
    }
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await spaceTagsOf(company)).toEqual([])
  })
})

describe('entity.suggest-spaces — the job', () => {
  it('fails permanently, with no network, when the lane is not routed', async () => {
    const exit = await Effect.runPromise(
      Effect.result(
        runSuggestSpaces(
          { entityId: company, userId: USER },
          { model: mockModel({ spaces: [], reason: 'x' }) },
        ),
      ),
    )
    expect(exit._tag).toBe('Failure')
    if (exit._tag === 'Failure') {
      expect(exit.failure).toBeInstanceOf(JobPermanent)
      expect(exit.failure.reason).toContain('No model is routed')
    }
  })
})
