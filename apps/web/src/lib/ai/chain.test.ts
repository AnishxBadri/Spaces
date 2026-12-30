import { randomUUID } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRun,
  attributeEvent,
  entity,
  link,
  note,
  objectDef,
  suggestion,
  workspace,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { decision } from '@spaces/core/ai/decision'
import { startsChains } from '@spaces/core/chain/actor'
import {
  Asker,
  Decider,
  Reader,
  StepParked,
  Writer,
  chain,
  step,
} from '@spaces/core/chain/step'
import type { AskCard, ChainDef } from '@spaces/core/chain/step'
import { ref } from '@spaces/core/context/ref'
import { setValuesEffect } from '@spaces/core/writes/attributes/values'
import { QUEUES } from '@spaces/core/queue/names'
import { enqueued } from '#/test/queue-stub'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { setAiCapsProgram } from './caps'
import { resumeChainProgram, resumeRunProgram, runChainProgram } from './chain'
import type { ChainOutcome } from './chain'
import { acceptProgram, rejectProgram } from './propose'
import { wakeDecidedWaitsProgram } from './chain-resume'
import { setAiRouteProgram } from './route'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A chain under one run, through the real run log, context assembler,
 * decision lane and suggestion writer. The model is the AI SDK's mock, so
 * nothing reaches a network; the fake chains are three steps each.
 */

const run = <TValue, TError>(e: Effect.Effect<TValue, TError>) =>
  Effect.runPromise(e)

const MEMBER_A = { id: FIXTURE_ACTOR.id }
/** Member A deciding a card. */
const PERSON_A: { type: 'user'; id: string } = {
  type: 'user',
  id: MEMBER_A.id,
}
const MEMBER_B = {
  id: `chain-member-b-${randomUUID().slice(0, 8)}`,
  name: 'Priya',
  email: `${randomUUID()}@fund.example`,
}

/** A classify model that always answers yes, and counts its calls. */
function yesModel() {
  const calls = { n: 0 }
  const model = new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-decider',
    doGenerate: () => {
      calls.n += 1
      return Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify({ pick: true }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 40,
            noCache: 40,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 3, text: 3, reasoning: undefined },
        },
        warnings: [],
      })
    },
  })
  return { model, calls }
}

async function aCompany(name: string): Promise<string> {
  const object = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!object) throw new Error('no companies object')
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, objectId: object.id })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  return row.id
}

async function aNoteOn(
  on: string,
  authorId: string,
  visibility: 'shared' | 'private',
  body: string,
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: body.slice(0, 20) })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(note).values({
    entityId: row.id,
    title: body.slice(0, 20),
    bodyMd: body,
    authorId,
    visibility,
  })
  await db.insert(link).values({
    fromEntityId: row.id,
    toEntityId: on,
    relation: 'tagged_in',
    source: 'manual',
  })
  return row.id
}

async function runRow(runId: string) {
  const row = (await db.select().from(aiRun).where(eq(aiRun.id, runId))).at(0)
  if (!row) throw new Error('no run')
  return row
}

const records = async (runId: string) =>
  (await runRow(runId)).steps.flatMap((s) =>
    s.chain_step === undefined ? [] : [{ ...s.chain_step, step: s }],
  )

beforeAll(async () => {
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoNothing()
  await db.insert(user).values(MEMBER_B)
  await run(
    setAiRouteProgram({
      lane: 'classify',
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'some-model',
    }),
  )
})

beforeEach(() => {
  enqueued.length = 0
})

// ---------- the fake chain: read, judge, note ----------

const Subject = Schema.Struct({ companyId: Schema.String })
const Read = Schema.Struct({
  companyId: Schema.String,
  refs: Schema.Array(Schema.String),
})
const Judged = Schema.Struct({
  companyId: Schema.String,
  fits: Schema.NullOr(Schema.Boolean),
})
const Noted = Schema.Struct({
  fits: Schema.NullOr(Schema.Boolean),
  actorId: Schema.String,
  via: Schema.Struct({ chain: Schema.String, runId: Schema.String }),
  startsChains: Schema.Boolean,
})

/** How often each body of the read-judge-note chain was entered. */
const entries = { read: 0 }

const readStep = step.fetch('read', { input: Subject, output: Read }, (input) =>
  Effect.gen(function* () {
    entries.read += 1
    const reader = yield* Reader
    const context = yield* reader.context(input.companyId, {
      audience: 'shared',
      budgetChars: 8000,
    })
    return {
      companyId: input.companyId,
      refs: context.items.map((i) => i.ref),
    }
  }),
)

const judgeStep = step.decide(
  'judge',
  { input: Read, output: Judged },
  (input) =>
    Effect.gen(function* () {
      const decider = yield* Decider
      const answer = yield* decider.decide('Does it fit?', decision.yesNo, {
        sensitivity: { sensitivity: 'normal' },
        budgetChars: 2000,
        instructions: 'Answer yes or no.',
      })
      return { companyId: input.companyId, fits: answer.answer?.pick ?? null }
    }),
)

const noteStep = step.act('note', { input: Judged, output: Noted }, (input) =>
  Effect.gen(function* () {
    const writer = yield* Writer
    yield* setValuesEffect({
      entityId: input.companyId,
      patch: { description: input.fits === true ? 'Fits' : 'Does not fit' },
      actor: writer.actor,
    }).pipe(Effect.orDie)
    return {
      fits: input.fits,
      actorId: writer.actor.id,
      via: writer.actor.via,
      startsChains: startsChains(writer.actor),
    }
  }),
)

const JUDGE: ChainDef<typeof Subject.Type, typeof Noted.Type> = {
  name: 'Judge a company',
  chain: chain(readStep, judgeStep, noteStep),
}

describe('a chain runs under one run', () => {
  it('runs its three steps as its member, one step record each', async () => {
    const companyId = await aCompany('Ampere Grid')
    const { model, calls } = yesModel()
    const outcome = await run(
      runChainProgram(
        JUDGE,
        { member: MEMBER_A, entityId: companyId, input: { companyId } },
        { model },
      ),
    )
    if (outcome.status !== 'done') throw new Error(JSON.stringify(outcome))
    expect(outcome.output).toEqual({
      fits: true,
      actorId: MEMBER_A.id,
      via: { chain: 'Judge a company', runId: outcome.runId },
      startsChains: false,
    })
    expect(calls.n).toBe(1)

    const row = await runRow(outcome.runId)
    expect(row).toMatchObject({
      task: 'Judge a company',
      status: 'done',
      entityId: companyId,
      startedByType: 'user',
      startedById: MEMBER_A.id,
      tokensIn: 40,
      tokensOut: 3,
    })
    expect(
      row.steps.map((s) => [
        s.chain_step?.kind,
        s.chain_step?.outcome,
        s.tool,
        s.tokens_in,
      ]),
    ).toEqual([
      ['fetch', 'done', null, null],
      ['decide', 'done', 'classify', 40],
      ['act', 'done', null, null],
    ])

    // The act step's write names the member; the chain rides on the actor.
    const event = (
      await db
        .select()
        .from(attributeEvent)
        .where(
          and(
            eq(attributeEvent.entityId, companyId),
            eq(attributeEvent.attrSlug, 'description'),
          ),
        )
    ).at(0)
    expect(event).toMatchObject({ actorType: 'user', actorId: MEMBER_A.id })
  })

  it('the cap parks it, and the resume runs only the step it parked on', async () => {
    const companyId = await aCompany('Brine Labs')
    const { model, calls } = yesModel()
    await run(setAiCapsProgram({ dailyTokens: 1, perRunTokens: null }))
    entries.read = 0
    const parked = await run(
      runChainProgram(
        JUDGE,
        { member: MEMBER_A, entityId: companyId, input: { companyId } },
        { model },
      ),
    )
    expect(parked).toMatchObject({ status: 'parked', at: 1 })
    expect((await runRow(parked.runId)).status).toBe('parked')
    expect(calls.n).toBe(0)

    await run(setAiCapsProgram({ dailyTokens: null, perRunTokens: null }))
    const resumed = await run(
      resumeChainProgram(JUDGE, parked.runId, { model }),
    )
    expect(resumed.status).toBe('done')
    expect(entries.read).toBe(1)
    expect(calls.n).toBe(1)
    expect(
      (await records(parked.runId)).map((r) => `${r.index}:${r.outcome}`),
    ).toEqual(['0:done', '1:parked', '1:done', '2:done'])
  })

  it('a run that is not stopped is not resumed, and two resumes run once', async () => {
    const companyId = await aCompany('Cobalt Works')
    const { model } = yesModel()
    const done = await run(
      runChainProgram(
        JUDGE,
        { member: MEMBER_A, entityId: companyId, input: { companyId } },
        { model },
      ),
    )
    const refused = await run(
      resumeChainProgram(JUDGE, done.runId, { model }).pipe(Effect.flip),
    )
    expect(refused._tag).toBe('ChainNotResumable')

    await run(setAiCapsProgram({ dailyTokens: 1, perRunTokens: null }))
    const parked = await run(
      runChainProgram(
        JUDGE,
        { member: MEMBER_A, entityId: companyId, input: { companyId } },
        { model },
      ),
    )
    await run(setAiCapsProgram({ dailyTokens: null, perRunTokens: null }))
    const both = await Promise.all([
      run(Effect.result(resumeChainProgram(JUDGE, parked.runId, { model }))),
      run(Effect.result(resumeChainProgram(JUDGE, parked.runId, { model }))),
    ])
    expect(both.filter((r) => r._tag === 'Success')).toHaveLength(1)
    expect(
      (await records(parked.runId)).filter((r) => r.outcome === 'done'),
    ).toHaveLength(3)
  })
})

// ---------- reads are the member's ----------

describe('a chain reads as its member', () => {
  it("a step reading as member A never sees member B's private note", async () => {
    const companyId = await aCompany('Dynamo Rail')
    const shared = await aNoteOn(
      companyId,
      MEMBER_A.id,
      'shared',
      'Shared: met the founders.',
    )
    const secret = await aNoteOn(
      companyId,
      MEMBER_B.id,
      'private',
      'Private: I doubt the CEO.',
    )
    const readOnly: ChainDef<typeof Subject.Type, typeof Read.Type> = {
      name: 'Read a company',
      chain: chain(readStep),
    }
    const asA = await run(
      runChainProgram(readOnly, {
        member: MEMBER_A,
        entityId: companyId,
        input: { companyId },
      }),
    )
    const asB = await run(
      runChainProgram(readOnly, {
        member: { id: MEMBER_B.id },
        entityId: companyId,
        input: { companyId },
      }),
    )
    if (asA.status !== 'done' || asB.status !== 'done')
      throw new Error('a read chain did not finish')
    expect(asA.output.refs).toContain(ref.note(shared))
    expect(asA.output.refs).not.toContain(ref.note(secret))
    // The note is there to be read: its author's chain reads it.
    expect(asB.output.refs).toContain(ref.note(secret))
  })
})

// ---------- parking anywhere, resuming once ----------

/** A small seeded generator, so a failing sequence replays from its seed. */
function rng(seed: number) {
  let s = seed >>> 0
  return (n: number) => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) % n) | 0
  }
}

const N = Schema.Struct({ n: Schema.Number })

/**
 * Three steps that each may park: `parks[i]` times at step `i` before it
 * finishes. `entered` and `finished` count each body's passes.
 */
function parkingChain(parks: Array<number>) {
  const entered = [0, 0, 0]
  const finished = [0, 0, 0]
  const pass = (i: number, n: number) =>
    Effect.gen(function* () {
      entered[i] += 1
      if (entered[i] <= parks[i])
        return yield* new StepParked({
          message: `parked at ${String(i)}`,
          resetsAt: null,
        })
      finished[i] += 1
      return { n }
    })
  const def: ChainDef<typeof N.Type, typeof N.Type> = {
    name: 'Park anywhere',
    chain: chain(
      step.decide('add one', { input: N, output: N }, (x) => pass(0, x.n + 1)),
      step.create('double', { input: N, output: N }, (x) => pass(1, x.n * 2)),
      step.decide('add three', { input: N, output: N }, (x) =>
        pass(2, x.n + 3),
      ),
    ),
  }
  return { def, entered, finished }
}

describe('a parked run resumes from its first unfinished step', () => {
  it('never repeats a finished step, wherever and however often it parks', async () => {
    const companyId = await aCompany('Ember Park')
    for (let seed = 1; seed <= 25; seed++) {
      const pick = rng(seed)
      const parks = [pick(3), pick(3), pick(3)]
      const start = pick(50)
      const { def, entered, finished } = parkingChain(parks)
      const label = `seed ${String(seed)}: parks ${parks.join(',')}`

      let outcome: ChainOutcome<typeof N.Type> = await run(
        runChainProgram(def, {
          member: MEMBER_A,
          entityId: companyId,
          input: { n: start },
        }),
      )
      const runId = outcome.runId
      let resumes = 0
      while (outcome.status === 'parked' && resumes < 10) {
        resumes += 1
        outcome = await run(resumeChainProgram(def, runId))
      }

      expect(outcome, label).toEqual({
        status: 'done',
        runId,
        output: { n: (start + 1) * 2 + 3 },
      })
      expect(resumes, label).toBe(parks[0] + parks[1] + parks[2])
      expect(finished, label).toEqual([1, 1, 1])
      expect(entered, label).toEqual(parks.map((p) => p + 1))
      const kept = await records(runId)
      expect(
        kept.filter((r) => r.outcome === 'done').map((r) => r.index),
        label,
      ).toEqual([0, 1, 2])
      expect(kept.filter((r) => r.outcome === 'parked').length, label).toBe(
        resumes,
      )
      expect((await runRow(runId)).status, label).toBe('done')
    }
  })
})

// ---------- waiting on a person ----------

const Asked = Schema.Struct({
  companyId: Schema.String,
  suggestionId: Schema.String,
  status: Schema.Literals(['accepted', 'rejected']),
})

/** Entries of the ask chain's first step, so a resume can show it ran once. */
const askEntries = { read: 0 }

const ASK: ChainDef<typeof Subject.Type, typeof Asked.Type> = {
  name: 'Ask about a company',
  chain: chain(
    step.fetch('read', { input: Subject, output: Subject }, (input) =>
      Effect.sync(() => {
        askEntries.read += 1
        return input
      }),
    ),
    step.ask('ask', { input: Subject, output: Asked }, (input) =>
      Effect.gen(function* () {
        const asker = yield* Asker
        const answer = yield* asker.ask({
          entityId: input.companyId,
          kind: 'attribute_patch',
          payload: {
            description: {
              value: 'Makes grid batteries',
              refs: [],
              confidence: 0.9,
            },
          },
          rationale: 'Read from the deck',
        })
        return { companyId: input.companyId, ...answer }
      }),
    ),
    step.act('settle', { input: Asked, output: Asked }, (input) =>
      Effect.succeed(input),
    ),
  ),
}

const cardsOf = (runId: string) =>
  db.select().from(suggestion).where(eq(suggestion.runId, runId))

describe('a waiting run resumes when its card is decided', () => {
  for (const decide of ['accept', 'reject'] as const)
    it(`waits on one card, and a ${decide} sends the resume that finishes it`, async () => {
      const companyId = await aCompany(`Flux ${decide}`)
      askEntries.read = 0
      const waiting = await run(
        runChainProgram(ASK, {
          member: MEMBER_A,
          entityId: companyId,
          input: { companyId },
        }),
      )
      if (waiting.status !== 'waiting') throw new Error(JSON.stringify(waiting))
      expect((await runRow(waiting.runId)).status).toBe('waiting')
      const cards = await cardsOf(waiting.runId)
      expect(cards).toHaveLength(1)
      expect(cards.at(0)).toMatchObject({
        id: waiting.suggestionId,
        status: 'open',
        proposedByType: 'user',
        proposedById: MEMBER_A.id,
      })

      // Resumed while the card is open, it waits again and opens nothing.
      const still = await run(resumeChainProgram(ASK, waiting.runId))
      expect(still).toMatchObject({
        status: 'waiting',
        suggestionId: waiting.suggestionId,
      })
      expect(await cardsOf(waiting.runId)).toHaveLength(1)
      expect(enqueued).toEqual([])

      if (decide === 'accept')
        await run(acceptProgram(waiting.suggestionId, PERSON_A))
      else await run(rejectProgram(waiting.suggestionId, PERSON_A))
      // An accepted description also queues its own embed; the resume is
      // what this run is owed.
      expect(enqueued.filter((e) => e.name !== QUEUES.embedSource)).toEqual([
        {
          name: QUEUES.resumeChain,
          data: { runId: waiting.runId },
          options: { singletonKey: waiting.runId },
        },
      ])

      const done = await run(resumeRunProgram(waiting.runId, [ASK]))
      expect(done).toEqual({
        status: 'done',
        runId: waiting.runId,
        output: {
          companyId,
          suggestionId: waiting.suggestionId,
          status: decide === 'accept' ? 'accepted' : 'rejected',
        },
      })
      expect(askEntries.read).toBe(1)
      expect(
        (await records(waiting.runId)).map((r) => `${r.index}:${r.outcome}`),
      ).toEqual(['0:done', '1:waiting', '1:done', '2:done'])
    })

  it('a decided card of no waiting run sends nothing', async () => {
    const companyId = await aCompany('Gale Systems')
    const { id } = await run(
      Effect.tryPromise(async () => {
        const row = (
          await db
            .insert(suggestion)
            .values({
              entityId: companyId,
              kind: 'attribute_patch',
              payload: {
                description: { value: 'x', refs: [], confidence: 0.9 },
              },
              proposedByType: 'user',
              proposedById: MEMBER_A.id,
            })
            .returning({ id: suggestion.id })
        ).at(0)
        if (!row) throw new Error('suggestion insert returned nothing')
        return row
      }),
    )
    await run(rejectProgram(id, PERSON_A))
    expect(enqueued).toEqual([])
  })
})

describe('two resumes of one run', () => {
  it('a resume that read the run before another resume advanced it goes on from where that one stopped', async () => {
    const companyId = await aCompany('Halyard Park')
    // Parks once at the second step and once at the third.
    const { def, entered, finished } = parkingChain([0, 1, 1])
    const parked = await run(
      runChainProgram(def, {
        member: MEMBER_A,
        entityId: companyId,
        input: { n: 1 },
      }),
    )
    expect(parked).toMatchObject({ status: 'parked', at: 1 })

    // B has read the run, parked at the second step. Before B reopens it,
    // A resumes it whole: A finishes the second step and parks at the third.
    const first: Array<ChainOutcome<typeof N.Type>> = []
    const late = await run(
      resumeChainProgram(def, parked.runId, {
        beforeReopen: resumeChainProgram(def, parked.runId).pipe(
          Effect.tap((a) => Effect.sync(() => first.push(a))),
          Effect.orDie,
          Effect.asVoid,
        ),
      }),
    )
    expect(first).toMatchObject([{ status: 'parked', at: 2 }])
    expect(late).toEqual({
      status: 'done',
      runId: parked.runId,
      output: { n: (1 + 1) * 2 + 3 },
    })
    // Nothing ran twice: B started at the third step, not the second.
    expect(finished).toEqual([1, 1, 1])
    expect(entered).toEqual([1, 2, 2])
  })
})

// ---------- the card an ask step waits on ----------

/** An ask chain over any card; `meanwhile` runs inside the step once the card is open. */
function askChain(
  card: (companyId: string) => AskCard,
  meanwhile: (suggestionId: string) => Effect.Effect<void> = () => Effect.void,
): ChainDef<typeof Subject.Type, typeof Asked.Type> {
  return {
    name: 'Ask about a card',
    chain: chain(
      step.fetch('read', { input: Subject, output: Subject }, (input) =>
        Effect.succeed(input),
      ),
      step.ask('ask', { input: Subject, output: Asked }, (input) =>
        Effect.gen(function* () {
          const asker = yield* Asker
          const answer = yield* asker
            .ask(card(input.companyId))
            .pipe(
              Effect.tapError((e) =>
                e._tag === 'StepWaiting'
                  ? meanwhile(e.suggestionId)
                  : Effect.void,
              ),
            )
          return { companyId: input.companyId, ...answer }
        }),
      ),
      step.act('settle', { input: Asked, output: Asked }, (input) =>
        Effect.succeed(input),
      ),
    ),
  }
}

const pairPayload = (pair: { newerId: string; olderId: string }) => ({
  ...pair,
  newerName: 'Memo v2',
  olderName: 'Memo v1',
  documentKind: 'other',
})

/** A `supersedes` card for one pair on a record, held once per pair whatever its status. */
const pairCard =
  (pair: { newerId: string; olderId: string }) =>
  (companyId: string): AskCard => ({
    entityId: companyId,
    kind: 'supersedes',
    payload: pairPayload(pair),
  })

async function aHeldCard(
  entityId: string,
  pair: { newerId: string; olderId: string },
  status: 'open' | 'rejected',
): Promise<string> {
  const row = (
    await db
      .insert(suggestion)
      .values({
        entityId,
        kind: 'supersedes',
        payload: pairPayload(pair),
        proposedByType: 'system',
        proposedById: null,
        status,
        ...(status === 'open'
          ? {}
          : { decidedBy: MEMBER_A.id, decidedAt: new Date() }),
      })
      .returning({ id: suggestion.id })
  ).at(0)
  if (!row) throw new Error('suggestion insert returned nothing')
  return row.id
}

const start = (companyId: string) => ({
  member: MEMBER_A,
  entityId: companyId,
  input: { companyId },
})

describe('an ask step handed a card it did not open', () => {
  it('a held card already decided answers at once', async () => {
    const companyId = await aCompany('Ion Decided')
    const pair = { newerId: randomUUID(), olderId: randomUUID() }
    const held = await aHeldCard(companyId, pair, 'rejected')
    const outcome = await run(
      runChainProgram(askChain(pairCard(pair)), start(companyId)),
    )
    expect(outcome).toEqual({
      status: 'done',
      runId: outcome.runId,
      output: { companyId, suggestionId: held, status: 'rejected' },
    })
  })

  it('a held open card of no run still wakes the run waiting on it', async () => {
    const companyId = await aCompany('Ion Held')
    const pair = { newerId: randomUUID(), olderId: randomUUID() }
    const held = await aHeldCard(companyId, pair, 'open')
    const def = askChain(pairCard(pair))
    const waiting = await run(runChainProgram(def, start(companyId)))
    expect(waiting).toMatchObject({ status: 'waiting', suggestionId: held })

    await run(rejectProgram(held, PERSON_A))
    expect(enqueued).toEqual([
      {
        name: QUEUES.resumeChain,
        data: { runId: waiting.runId },
        options: { singletonKey: waiting.runId },
      },
    ])
    expect(await run(resumeRunProgram(waiting.runId, [def]))).toMatchObject({
      status: 'done',
      output: { suggestionId: held, status: 'rejected' },
    })
  })

  it('a card closed beside an accepted one, for the same pair, wakes its run', async () => {
    const here = await aCompany('Jet Here')
    const there = await aCompany('Jet There')
    const newer = await aNoteOn(here, MEMBER_A.id, 'shared', 'Memo v2')
    const older = await aNoteOn(here, MEMBER_A.id, 'shared', 'Memo v1')
    const pair = { newerId: newer, olderId: older }
    const def = askChain(pairCard(pair))
    const waiting = await run(runChainProgram(def, start(here)))
    if (waiting.status !== 'waiting') throw new Error(waiting.status)
    const beside = await aHeldCard(there, pair, 'open')

    await run(acceptProgram(beside, PERSON_A))
    expect(enqueued).toEqual([
      {
        name: QUEUES.resumeChain,
        data: { runId: waiting.runId },
        options: { singletonKey: waiting.runId },
      },
    ])
    expect(await run(resumeRunProgram(waiting.runId, [def]))).toMatchObject({
      status: 'done',
      output: { suggestionId: waiting.suggestionId, status: 'accepted' },
    })
  })
})

describe('a decision the run did not hear', () => {
  it('a card decided before the run said it waits still wakes it', async () => {
    const companyId = await aCompany('Kite Early')
    // The card is rejected inside the step, while the run is still running:
    // the reject's own wake finds no waiting run.
    const def = askChain(
      (id) => ({
        entityId: id,
        kind: 'attribute_patch',
        payload: { description: { value: 'Kites', refs: [], confidence: 0.9 } },
      }),
      (suggestionId) =>
        rejectProgram(suggestionId, PERSON_A).pipe(Effect.orDie, Effect.asVoid),
    )
    const waiting = await run(runChainProgram(def, start(companyId)))
    expect(waiting.status).toBe('waiting')
    expect(enqueued).toEqual([
      {
        name: QUEUES.resumeChain,
        data: { runId: waiting.runId },
        options: { singletonKey: waiting.runId },
      },
    ])
    expect(await run(resumeRunProgram(waiting.runId, [def]))).toMatchObject({
      status: 'done',
      output: { status: 'rejected' },
    })
  })

  it('a run left waiting on a decided card is found by the wake sweep', async () => {
    const companyId = await aCompany('Kite Lost')
    const def = askChain((id) => ({
      entityId: id,
      kind: 'attribute_patch',
      payload: { description: { value: 'Lost', refs: [], confidence: 0.9 } },
    }))
    const waiting = await run(runChainProgram(def, start(companyId)))
    if (waiting.status !== 'waiting') throw new Error(waiting.status)
    await run(rejectProgram(waiting.suggestionId, PERSON_A))
    // The decision's send is lost. The sweep reads every waiting run in the
    // file's database, so only this run's send is asserted.
    enqueued.length = 0
    expect(await run(wakeDecidedWaitsProgram())).toBeGreaterThanOrEqual(1)
    expect(enqueued).toContainEqual({
      name: QUEUES.resumeChain,
      data: { runId: waiting.runId },
      options: { singletonKey: waiting.runId },
    })
  })
})

describe('a run the sweep could wake forever', () => {
  const lostCard = askChain((id) => ({
    entityId: id,
    kind: 'attribute_patch',
    payload: { description: { value: 'Gone', refs: [], confidence: 0.9 } },
  }))

  it('a run whose card was deleted is woken and closed failed', async () => {
    const companyId = await aCompany('Lumen Deleted')
    const waiting = await run(runChainProgram(lostCard, start(companyId)))
    if (waiting.status !== 'waiting') throw new Error(waiting.status)
    // As a record's delete cascades to its cards.
    await db.delete(suggestion).where(eq(suggestion.id, waiting.suggestionId))

    enqueued.length = 0
    await run(wakeDecidedWaitsProgram())
    expect(enqueued).toContainEqual({
      name: QUEUES.resumeChain,
      data: { runId: waiting.runId },
      options: { singletonKey: waiting.runId },
    })
    expect(await run(resumeRunProgram(waiting.runId, [lostCard]))).toEqual({
      status: 'failed',
      runId: waiting.runId,
      at: 1,
      error: 'The card this run waited on was deleted',
    })
    expect(await runRow(waiting.runId)).toMatchObject({
      status: 'failed',
      error: 'The card this run waited on was deleted',
    })
  })

  it('a run of no chain the app runs is closed failed, so the sweep sends it no more', async () => {
    const companyId = await aCompany('Lumen Unknown')
    const waiting = await run(runChainProgram(lostCard, start(companyId)))
    if (waiting.status !== 'waiting') throw new Error(waiting.status)
    await run(rejectProgram(waiting.suggestionId, PERSON_A))

    const refused = await run(
      resumeRunProgram(waiting.runId, []).pipe(Effect.flip),
    )
    expect(refused).toMatchObject({
      _tag: 'ChainNotResumable',
      message: 'That run is of no chain the app runs',
    })
    expect(await runRow(waiting.runId)).toMatchObject({
      status: 'failed',
      error: 'That run is of no chain the app runs',
    })
    enqueued.length = 0
    await run(wakeDecidedWaitsProgram())
    expect(enqueued.map((e) => e.data)).not.toContainEqual({
      runId: waiting.runId,
    })
  })
})
