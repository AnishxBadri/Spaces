import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNotNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  attribute,
  credential,
  entity,
  link,
  note,
  standingLine,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import {
  optionProposalLine,
  readOptionProposals,
} from '@spaces/core/ai/attribute-ai'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { QUEUES } from '@spaces/core/queue/names'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { enqueued } from '#web/test/queue-stub'
import { storeCredential } from '@spaces/core/writes/vault'
import {
  addProposedOptionProgram,
  attributeRunProgram,
  attributeRunStatusProgram,
  cellKey,
  openCellProposalsProgram,
  pressAttributeRunProgram,
} from '#web/lib/ai/attribute-run'
import { acceptProgram } from '#web/lib/ai/propose'
import { setAiRouteProgram } from '#web/lib/ai/route'
import {
  createObjectProgram,
  createRecordProgram,
} from '@spaces/core/writes/attributes/object-registry'
import { createAttributeProgram } from '@spaces/core/writes/attributes/create'
import { updateAttributeProgram } from '@spaces/core/writes/attributes/update'
import { objectIdForKindAsync } from '@spaces/core/writes/attributes/objects'
import { createRelationshipProgram } from '@spaces/core/writes/attributes/relationship'
import { setValues } from '@spaces/core/writes/attributes/values'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { JobPermanent } from '../run-job'
import { runAttributeRun } from './attribute-run'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * One AI attribute cell end to end — on a custom "Fund" object, so
 * the affordance is shown to need no AI-specific code per object: the
 * config written through the attribute's own update path, the press, the
 * run through an injected model (`MockLanguageModelV4`, no network), the
 * suggestion with its rationale and refs, the cell's "proposed" state, the
 * registry proposal for an option the attribute lacks, and the decision.
 */

const USER = FIXTURE_ACTOR.id
const DECIDER = { type: 'user', id: USER } as const
const ME = { type: 'user', id: USER } as const

/**
 * A model that answers `answer(refs)`, handed the refs the rendered prompt
 * carried — so an answer can cite what the assembler actually gave it.
 */
function mockModel(answer: (refs: Array<string>) => object) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: (options) => {
      const text = JSON.stringify(options.prompt)
      const refs = [...text.matchAll(/\[([a-z]+:[^\]\s]+)\]/g)].map((m) => m[1])
      return Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify(answer(refs)) }],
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

async function routeLanes() {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: 'sk-ant-test-attribute-run',
    meta: {},
    createdBy: USER,
  })
  for (const lane of ['classify', 'synthesize'] as const)
    await Effect.runPromise(
      setAiRouteProgram({
        lane,
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
}

const run = (
  entityId: string,
  attributeId: string,
  answer: (refs: Array<string>) => object,
) => {
  const model = mockModel(answer)
  return Effect.runPromise(
    attributeRunProgram({ entityId, attributeId, userId: USER, model }),
  ).then((result) => ({ result, model }))
}

const patchesOf = (entityId: string) =>
  db
    .select()
    .from(suggestion)
    .where(
      and(
        eq(suggestion.entityId, entityId),
        eq(suggestion.kind, 'attribute_patch'),
      ),
    )

async function noteOn(recordId: string, bodyMd: string) {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Call', createdBy: USER })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('insert returned nothing')
  await db.insert(note).values({
    entityId: ent.id,
    title: 'Call',
    bodyMd,
    authorId: USER,
    visibility: 'shared',
  })
  await db.insert(link).values({
    fromEntityId: ent.id,
    toEntityId: recordId,
    relation: 'tagged_in',
    source: 'manual',
  })
}

let fundObject: string
let strategy: string
let whyNow: string
let vintage: string
let fund: string

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
  await db.delete(workspace).where(eq(workspace.id, 1))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const tag = Math.random().toString(36).slice(2, 8)
  fundObject = (
    await Effect.runPromise(
      createObjectProgram({
        singular: `Fund ${tag}`,
        plural: `Funds ${tag}`,
        createdBy: USER,
      }),
    )
  ).id
  strategy = (
    await Effect.runPromise(
      createAttributeProgram({
        objectId: fundObject,
        name: 'Strategy',
        type: 'select',
        options: [{ label: 'Venture' }, { label: 'Buyout' }],
        createdBy: USER,
      }),
    )
  ).id
  whyNow = (
    await Effect.runPromise(
      createAttributeProgram({
        objectId: fundObject,
        name: 'Why now?',
        type: 'text',
        createdBy: USER,
      }),
    )
  ).id
  vintage = (
    await Effect.runPromise(
      createAttributeProgram({
        objectId: fundObject,
        name: 'Vintage',
        type: 'number',
        createdBy: USER,
      }),
    )
  ).id
  fund = (
    await Effect.runPromise(
      createRecordProgram({
        objectId: fundObject,
        name: `Northwind Fund I ${tag}`,
        actor: ME,
        source: 'manual',
      }),
    )
  ).id
  await noteOn(fund, 'Northwind raises a seed-stage venture fund in 2026.')
})

afterEach(() => {
  vi.restoreAllMocks()
})

const configure = (
  id: string,
  ai: {
    mode: 'classify' | 'summarize' | 'prompt' | 'research'
    prompt: string
  },
) => Effect.runPromise(updateAttributeProgram({ id, config: { ai } }))

describe('the config — options.ai, the spec’s config.ai', () => {
  it('is written through the attribute’s update path, lane from the mode', async () => {
    await configure(whyNow, {
      mode: 'prompt',
      prompt: 'Why is {{strategy}} the right bet now?',
    })
    const row = (
      await db.select().from(attribute).where(eq(attribute.id, whyNow))
    ).at(0)
    expect(row?.options.ai).toEqual({
      mode: 'prompt',
      prompt: 'Why is {{strategy}} the right bet now?',
      variables: ['strategy'],
      lane: 'synthesize',
    })
  })

  it('refuses a mode the type cannot hold: classify on text, summarize on select', async () => {
    await expect(
      configure(whyNow, { mode: 'classify', prompt: '' }),
    ).rejects.toThrow(/not a mode a text attribute can hold/)
    await expect(
      configure(strategy, { mode: 'summarize', prompt: '' }),
    ).rejects.toThrow(/not a mode a select attribute can hold/)
  })
})

describe('an attribute with no ai config', () => {
  it('has no trigger to press: a press is refused and nothing is queued', async () => {
    await routeLanes()
    const pressed = await Effect.runPromise(
      pressAttributeRunProgram(fund, vintage, USER),
    )
    expect(pressed).toEqual({
      status: 'refused',
      message: 'Vintage is not an AI attribute',
    })
    expect(enqueued).toEqual([])
  })
})

describe('one cell on a custom object', () => {
  it('press → one job keyed on the cell; a second press is already running', async () => {
    await routeLanes()
    await configure(whyNow, { mode: 'prompt', prompt: 'Why now?' })
    expect(
      await Effect.runPromise(pressAttributeRunProgram(fund, whyNow, USER)),
    ).toEqual({ status: 'queued' })
    expect(enqueued).toEqual([
      {
        name: QUEUES.attributeRun,
        data: { entityId: fund, attributeId: whyNow, userId: USER },
        options: { singletonKey: cellKey(fund, whyNow) },
      },
    ])
    expect(
      await Effect.runPromise(pressAttributeRunProgram(fund, whyNow, USER)),
    ).toEqual({ status: 'already-running' })
    expect(
      await Effect.runPromise(attributeRunStatusProgram(fund, whyNow)),
    ).toEqual({ state: 'running' })
  })

  it('an unrouted lane is refused at the button', async () => {
    await configure(whyNow, { mode: 'prompt', prompt: 'Why now?' })
    const pressed = await Effect.runPromise(
      pressAttributeRunProgram(fund, whyNow, USER),
    )
    expect(pressed.status).toBe('refused')
    expect(enqueued).toEqual([])
  })

  it('a run writes one suggestion with rationale and refs; the cell reads proposed; a re-run is refused', async () => {
    await routeLanes()
    await configure(whyNow, {
      mode: 'prompt',
      prompt: 'Why is a {{strategy}} fund raising now?',
    })
    const { result, model } = await run(fund, whyNow, (refs) => ({
      why_now: {
        value: 'Seed valuations have reset after 2025.',
        refs: refs.slice(0, 1),
        confidence: 0.7,
      },
      reason: 'The call note dates the raise.',
    }))
    // The context is the assembler, not the values alone: the note is in it.
    expect(JSON.stringify(model.doGenerateCalls[0].prompt)).toContain(
      'seed-stage venture fund',
    )
    // The schema is the registry's, narrowed to the one attribute.
    const format = model.doGenerateCalls[0].responseFormat
    const schema = format?.type === 'json' ? format.schema : undefined
    expect(Object.keys(Reflect.get(schema ?? {}, 'properties') ?? {})).toEqual([
      'why_now',
      'reason',
    ])

    expect(result.skipped).toBeNull()
    expect(result.suggestions).toHaveLength(1)
    const rows = await patchesOf(fund)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.status).toBe('open')
    expect(row.rationale).toContain('The call note dates the raise.')
    expect(row.refs.length).toBeGreaterThan(0)
    expect(row.payload).toMatchObject({
      why_now: { value: 'Seed valuations have reset after 2025.' },
    })
    // A suggestion, never a value.
    const held = (
      await db
        .select({ values: entity.values })
        .from(entity)
        .where(eq(entity.id, fund))
    ).at(0)
    expect(held?.values.why_now).toBeUndefined()

    expect(await Effect.runPromise(openCellProposalsProgram([fund]))).toEqual([
      { entityId: fund, slug: 'why_now' },
    ])
    expect(
      await Effect.runPromise(pressAttributeRunProgram(fund, whyNow, USER)),
    ).toEqual({ status: 'already-proposed' })
    const again = await Effect.runPromise(
      Effect.result(
        attributeRunProgram({
          entityId: fund,
          attributeId: whyNow,
          userId: USER,
          model: mockModel(() => ({ reason: 'x' })),
        }),
      ),
    )
    expect(again._tag).toBe('Failure')
    expect(await patchesOf(fund)).toHaveLength(1)

    // A person decides: the value lands, by the accepter, and the cell clears.
    await Effect.runPromise(acceptProgram(row.id, DECIDER))
    const after = (
      await db
        .select({ values: entity.values })
        .from(entity)
        .where(eq(entity.id, fund))
    ).at(0)
    expect(after?.values.why_now).toBe('Seed valuations have reset after 2025.')
    expect(await Effect.runPromise(openCellProposalsProgram([fund]))).toEqual(
      [],
    )
  })

  it('reads the fund’s memory into the cell’s context and never the presser’s own', async () => {
    await routeLanes()
    await configure(whyNow, { mode: 'prompt', prompt: 'Why now?' })
    await db.insert(standingLine).values([
      { kind: 'guidance', text: 'FUND: answer in one sentence.' },
      { kind: 'guidance', userId: USER, text: 'MINE: be blunt.' },
    ])
    const { model } = await run(fund, whyNow, () => ({ reason: 'Nothing.' }))
    const prompt = JSON.stringify(model.doGenerateCalls[0].prompt)
    expect(prompt).toContain('Memory · the fund: FUND: answer in one sentence.')
    expect(prompt).not.toContain('MINE')
  })

  it('no answer writes nothing and does not raise', async () => {
    await routeLanes()
    await configure(whyNow, { mode: 'summarize', prompt: '' })
    const { result } = await run(fund, whyNow, () => ({ reason: 'nothing' }))
    expect(result.suggestions).toEqual([])
    expect(result.skipped).toContain('no answer for Why now?')
    expect(await patchesOf(fund)).toEqual([])
  })
})

/** The schema a call was held to, as the model was handed it. */
const schemaOf = (model: MockLanguageModelV4) => {
  const format = model.doGenerateCalls.at(0)?.responseFormat
  return format?.type === 'json' ? format.schema : undefined
}

const optionIds = async (attributeId: string) =>
  (await db.select().from(attribute).where(eq(attribute.id, attributeId)))
    .at(0)
    ?.options.options?.map((o) => o.id) ?? []

describe('a field with options runs as a decision over them', () => {
  it('a select AI field proposes only one of its own options', async () => {
    await routeLanes()
    await configure(strategy, { mode: 'classify', prompt: '' })
    const ids = await optionIds(strategy)
    expect(ids).toHaveLength(2)

    // Off the list: never a value, never a new option, one line why.
    const off = await run(fund, strategy, () => ({
      pick: 'Secondaries',
      confidence: 0.6,
      reason: 'It buys LP stakes.',
    }))
    expect(Reflect.get(schemaOf(off.model) ?? {}, 'properties')).toMatchObject({
      pick: { type: 'string', enum: ids },
    })
    expect(off.result.suggestions).toEqual([])
    expect(off.result.skipped).toContain(
      '"Secondaries" is not an option of Strategy',
    )
    expect(await patchesOf(fund)).toEqual([])

    // One of its own: proposed, with the reason beside it.
    const venture = ids[0]
    const on = await run(fund, strategy, () => ({
      pick: venture,
      confidence: 0.8,
      reason: 'A seed-stage venture fund.',
    }))
    expect(on.result.skipped).toBeNull()
    const rows = await patchesOf(fund)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toMatchObject({
      strategy: { value: venture, confidence: 0.8 },
    })
    expect(rows[0].rationale).toContain('A seed-stage venture fund.')
  })

  it('a rating picks one of its steps, a checkbox yes or no', async () => {
    await routeLanes()
    const make = (name: string, type: 'rating' | 'checkbox') =>
      Effect.runPromise(
        createAttributeProgram({
          objectId: fundObject,
          name,
          type,
          createdBy: USER,
        }),
      ).then((a) => a.id)
    const conviction = await make('Conviction', 'rating')
    const leads = await make('Leads', 'checkbox')
    await configure(conviction, { mode: 'classify', prompt: '' })
    await configure(leads, { mode: 'classify', prompt: '' })

    const rated = await run(fund, conviction, () => ({
      pick: '4',
      confidence: 0.7,
      reason: 'r',
    }))
    expect(
      Reflect.get(schemaOf(rated.model) ?? {}, 'properties'),
    ).toMatchObject({ pick: { enum: ['1', '2', '3', '4', '5'] } })
    expect(rated.result.suggestions[0].payload).toMatchObject({
      conviction: { value: 4 },
    })

    const ticked = await run(fund, leads, () => ({
      pick: true,
      confidence: 0.9,
      reason: 'r',
    }))
    expect(ticked.result.suggestions[0].payload).toMatchObject({
      leads: { value: true },
    })

    // Both went to the classify lane.
    for (const id of [conviction, leads])
      expect(
        (
          await db
            .select({ options: attribute.options })
            .from(attribute)
            .where(eq(attribute.id, id))
        ).at(0)?.options.ai?.lane,
      ).toBe('classify')
  })

  it('an option proposal written before still adds its option from Review', async () => {
    await routeLanes()
    await configure(strategy, { mode: 'classify', prompt: '' })
    const proposal = await Effect.runPromise(
      proposeProgram({
        entityId: fund,
        kind: 'attribute_patch',
        payload: {},
        rationale: optionProposalLine({
          slug: 'strategy',
          name: 'Strategy',
          label: 'Secondaries',
        }),
        refs: [],
        proposedBy: ME,
      }),
    )
    expect(readOptionProposals(proposal.rationale)).toEqual([
      { slug: 'strategy', name: 'Strategy', label: 'Secondaries' },
    ])
    // The cell reads proposed on the registry proposal too.
    expect(await Effect.runPromise(openCellProposalsProgram([fund]))).toEqual([
      { entityId: fund, slug: 'strategy' },
    ])
    const added = await Effect.runPromise(
      addProposedOptionProgram(proposal.id, 'Secondaries', USER),
    )
    expect(added).toEqual({
      attribute: 'Strategy',
      label: 'Secondaries',
      added: true,
    })
    const after = (
      await db.select().from(attribute).where(eq(attribute.id, strategy))
    ).at(0)
    expect(after?.options.options?.map((o) => o.label)).toEqual([
      'Venture',
      'Buyout',
      'Secondaries',
    ])
    const closed = (
      await db.select().from(suggestion).where(eq(suggestion.id, proposal.id))
    ).at(0)
    expect(closed?.status).toBe('accepted')
    expect(closed?.decidedBy).toBe(USER)
  })
})

describe('the job', () => {
  it('a refused run is permanent, with the sentence', async () => {
    await configure(whyNow, { mode: 'prompt', prompt: 'x' })
    const outcome = await Effect.runPromise(
      Effect.result(
        runAttributeRun(
          { entityId: fund, attributeId: whyNow, userId: USER },
          { model: mockModel(() => ({ reason: 'x' })) },
        ),
      ),
    )
    expect(outcome._tag).toBe('Failure')
    if (outcome._tag === 'Failure') {
      expect(outcome.failure).toBeInstanceOf(JobPermanent)
      expect(outcome.failure.reason).toContain('synthesize')
    }
  })
})

describe('a variable through a relationship’s inverse half', () => {
  it('resolves to the records on the other side, by name (D69)', async () => {
    await routeLanes()
    const companies = await objectIdForKindAsync('company')
    // Owned on the company side, so the fund's half is the derived one.
    const pair = await Effect.runPromise(
      createRelationshipProgram({
        objectId: companies,
        name: 'Backs',
        targetObjectId: fundObject,
        inverseName: 'Portfolio',
        cardinality: 'N:N',
        createdBy: USER,
      }),
    )
    const co = await resolveEntity({
      kind: 'company',
      name: 'Halcyon Backed',
      source: { class: 'manual' },
    })
    await setValues({
      entityId: co.entityId,
      patch: { [pair.a.slug]: [fund] },
      actor: ME,
    })
    await configure(whyNow, {
      mode: 'prompt',
      prompt: `Why now, given {{${pair.b.slug}}}?`,
    })
    const { model } = await run(fund, whyNow, () => ({
      why_now: { value: 'x', refs: [], confidence: 0.5 },
      reason: 'x',
    }))
    // The prompt keeps the variable's name; the row's value comes last.
    const sent = JSON.stringify(model.doGenerateCalls[0].prompt)
    expect(sent).toContain(`Why now, given {{${pair.b.slug}}}?`)
    expect(sent).toContain(`{{${pair.b.slug}}}: Halcyon Backed`)
  })
})
