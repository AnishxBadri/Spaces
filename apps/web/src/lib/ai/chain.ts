import { Effect, Schema } from 'effect'
import type { LanguageModel } from 'ai'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { aiRun, suggestion } from '@spaces/db/schema'
import type { AiRunStep, ChainStepRecord } from '@spaces/db/schema'
import type { Json } from '@spaces/core/json'
import type {
  AnyOf,
  DecisionShape,
  EachOneOf,
  OneOf,
  Score,
  YesNo,
} from '@spaces/core/ai/decision'
import type { ChainActor } from '@spaces/core/chain/actor'
import {
  Asker,
  Creator,
  Decider,
  Reader,
  StepFailed,
  StepParked,
  StepWaiting,
  Writer,
  readValue,
  storeValue,
} from '@spaces/core/chain/step'
import type {
  ChainDef,
  ChainStep,
  DecideStepOptions,
  Decision,
  ModelStepOptions,
} from '@spaces/core/chain/step'
import { assembleProgram } from '@spaces/core/writes/context/assemble'
import { sensitivityFor } from '@spaces/core/writes/ai/sensitivity-for'
import {
  SuggestionInvalid,
  proposeProgram,
} from '@spaces/core/writes/suggestions/propose'
import { capMessage } from './caps'
import { completeMessage, completeProgram } from './complete'
import type {
  CompleteFailure,
  CompleteOptions,
  CompleteResult,
} from './complete'
import { decideProgram } from './decide'
import {
  addStepProgram,
  closeRunProgram,
  openRunProgram,
  reopenRunProgram,
  suggestionOfOutputRef,
  suggestionOutputRef,
} from './run'
import type { RunOutcome, RunStepInput, RunWriteFailed } from './run'
import { SimilarLaneLive } from './similar'
import { wakeRunsOnCardsProgram } from './chain-resume'
import { PLACE_CHAIN } from '#/lib/spaces/place-chain'

/**
 * The chain runner: a chain's steps under one `ai_run`, one step record per
 * step with its kind, outcome, tokens and stored output.
 * - The chain runs as its member. The `Reader` reads as them, the model
 *   steps call as them, and the `Writer` hands the act step an actor naming
 *   them with the chain as the means, which `startsChains` refuses. The
 *   means lives on the actor in memory only: the rows a write leaves name
 *   the member, and nothing stored names the chain but its run.
 * - The cap (`CapExceeded`) parks the run; an ask step's card leaves it
 *   waiting. Either resumes, by run id, from the first step with no `done`
 *   record, its input read back from the run: the output the step before it
 *   stored, or the chain's input stored on a stopped first step.
 * - A step that parks is run again whole on resume: the unit of resume is
 *   the step, so a step's calls before the one the cap refused are made again.
 */

/** The test seam: an injected model, and the worker attempt the run is in. */
export type ChainSeam = {
  model?: LanguageModel
  jobRunId?: string
  /** Runs between a resume's read of the run and its reopen. */
  beforeReopen?: Effect.Effect<void>
}

export type ChainStart<TIn> = {
  /** The member the chain acts for: every read is theirs, every write names them. */
  member: { id: string }
  /** The record the run is about. */
  entityId: string | null
  input: TIn
}

export type ChainOutcome<TOut> =
  | { status: 'done'; runId: string; output: TOut }
  | { status: 'parked'; runId: string; at: number; message: string }
  | { status: 'waiting'; runId: string; at: number; suggestionId: string }
  | { status: 'failed'; runId: string; at: number; error: string }

/** The run cannot be resumed: not a waiting or parked run of this chain. */
export class ChainNotResumable extends Schema.TaggedError<ChainNotResumable>()(
  'ChainNotResumable',
  { runId: Schema.String, message: Schema.String },
) {}

/** The run, or the card an ask step opened, could not be read. */
export class ChainReadFailed extends Schema.TaggedError<ChainReadFailed>()(
  'ChainReadFailed',
  { cause: Schema.Defect() },
) {
  override message = 'Could not read the run'
}

/**
 * The app's chains, by name, for a resume that knows only the run id. A
 * chain the app runs is listed here, or its parked and waiting runs cannot
 * be resumed.
 */
export const APP_CHAINS: ReadonlyArray<ChainDef<unknown, unknown>> = [
  PLACE_CHAIN,
]

// ---------- one step's capability ----------

/** What a step's model calls reported, summed for its record. */
type Tally = {
  model: string | null
  tokensIn: number | null
  tokensOut: number | null
  tokensCached: number | null
  credentialId: string | null
}

const add = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : a + b

const counted = (tally: Tally, call: CompleteResult) =>
  Effect.sync(() => {
    tally.model = call.target.model
    tally.tokensIn = add(tally.tokensIn, call.usage.tokensIn)
    tally.tokensOut = add(tally.tokensOut, call.usage.tokensOut)
    tally.tokensCached = add(tally.tokensCached, call.usage.tokensCached)
    tally.credentialId ??= call.credentialId
  })

/** The cap parks; every other refusal fails the step with its sentence. */
const modelFailure = (failure: CompleteFailure): StepFailed | StepParked =>
  failure._tag === 'CapExceeded'
    ? new StepParked({
        message: capMessage(failure),
        resetsAt: failure.resetsAt,
      })
    : new StepFailed({ message: completeMessage(failure) })

type Env = {
  name: string
  runId: string
  member: { id: string }
  seam: ChainSeam
}

/** The options every call of the run shares: the member as caller, the run. */
function callOptions(
  env: Env,
  opts: ModelStepOptions,
): Omit<CompleteOptions, 'subject'> {
  return {
    caller: { type: 'user', id: env.member.id },
    sensitivity: opts.sensitivity.sensitivity,
    ...(opts.sensitivity.sensitivity === 'sensitive'
      ? { via: opts.sensitivity.via }
      : {}),
    budgetChars: opts.budgetChars,
    instructions: opts.instructions,
    ...(opts.shared === undefined ? {} : { shared: opts.shared }),
    ...(opts.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: opts.maxOutputTokens }),
    ...(env.seam.model === undefined ? {} : { model: env.seam.model }),
    ...(env.seam.jobRunId === undefined ? {} : { jobRunId: env.seam.jobRunId }),
    runId: env.runId,
  }
}

/**
 * The reads a member may make, as a fetch step is handed them; also what a
 * caller reads with before it decides to open a run at all.
 */
export function memberReader(member: { id: string }): Reader['Service'] {
  return {
    member,
    context: (entityId, opts) =>
      assembleProgram(
        { entityId },
        { ...opts, user: member, asOf: new Date().toISOString() },
      ).pipe(
        Effect.provide(SimilarLaneLive),
        Effect.mapError(
          (failure) =>
            new StepFailed({
              message:
                failure._tag === 'ContextEntityNotFound'
                  ? 'That record is gone'
                  : "Could not read the record's context",
            }),
        ),
      ),
    sensitivity: (entityId) =>
      sensitivityFor(entityId).pipe(
        Effect.mapError(
          () =>
            new StepFailed({
              message: "Could not read the record's sensitivity",
            }),
        ),
      ),
  }
}

function deciderFor(env: Env, tally: Tally): Decider['Service'] {
  return deciderOf(
    (opts) => callOptions(env, opts),
    (call) => counted(tally, call),
  )
}

/**
 * A `Decider` over `decideProgram`: each call sent with `base`'s options
 * and handed to `onCall` once answered. The runner counts it into the step's
 * record; the placement eval counts it and records nothing.
 */
export function deciderOf(
  base: (opts: DecideStepOptions) => Omit<CompleteOptions, 'subject'>,
  onCall: (call: CompleteResult) => Effect.Effect<void>,
): Decider['Service'] {
  function decide<TOption extends string>(
    question: string,
    shape: OneOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<OneOf<TOption>>, StepFailed | StepParked>
  function decide<TOption extends string>(
    question: string,
    shape: AnyOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<AnyOf<TOption>>, StepFailed | StepParked>
  function decide(
    question: string,
    shape: YesNo,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<YesNo>, StepFailed | StepParked>
  function decide(
    question: string,
    shape: Score,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<Score>, StepFailed | StepParked>
  function decide<TOption extends string>(
    question: string,
    shape: EachOneOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<EachOneOf<TOption>>, StepFailed | StepParked>
  function decide(
    question: string,
    shape: DecisionShape,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<DecisionShape>, StepFailed | StepParked>
  function decide(
    question: string,
    shape: DecisionShape,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<DecisionShape>, StepFailed | StepParked> {
    return decideProgram(question, shape, {
      ...base(opts),
      ...(opts.items === undefined ? {} : { items: opts.items }),
      ...(opts.withReason === undefined ? {} : { withReason: opts.withReason }),
    }).pipe(
      Effect.tap(({ call }) => onCall(call)),
      Effect.map(({ call, ...reading }) => ({
        ...reading,
        model: call.target.model,
      })),
      Effect.mapError(modelFailure),
    )
  }
  return { decide }
}

function creatorFor(env: Env, tally: Tally): Creator['Service'] {
  return {
    create: (subject, opts) =>
      completeProgram('synthesize', opts.items ?? [], undefined, {
        ...callOptions(env, opts),
        subject,
      }).pipe(
        Effect.mapError(modelFailure),
        Effect.tap((call) => counted(tally, call)),
        Effect.flatMap((call) =>
          call.output.kind === 'text'
            ? Effect.succeed(call.output.text)
            : Effect.fail(
                new StepFailed({ message: 'The model wrote no text' }),
              ),
        ),
      ),
  }
}

/** The actor an act step writes with: the member, by way of this chain's run. */
const actorFor = (env: Env): ChainActor => ({
  type: 'user',
  id: env.member.id,
  via: { chain: env.name, runId: env.runId },
})

/**
 * One card per ask step. `opened` is the card an earlier pass of this step
 * left the run waiting on: asked again, it answers once that card is decided
 * and waits on it, opening nothing, while it is open.
 */
function askerFor(env: Env, opened: string | null): Asker['Service'] {
  const held = { asked: false }
  return {
    ask: (card) =>
      Effect.gen(function* () {
        if (held.asked)
          return yield* new StepFailed({
            message: 'An ask step opens one card',
          })
        held.asked = true
        if (opened !== null) {
          const row = (yield* Effect.tryPromise({
            try: () =>
              db
                .select({ status: suggestion.status })
                .from(suggestion)
                .where(eq(suggestion.id, opened)),
            catch: () => new StepFailed({ message: 'Could not read the card' }),
          })).at(0)
          if (!row)
            return yield* new StepFailed({
              message: 'The card this run waited on was deleted',
            })
          if (row.status === 'open')
            return yield* new StepWaiting({ suggestionId: opened })
          return { suggestionId: opened, status: row.status }
        }
        const proposed = yield* proposeProgram({
          ...card,
          runId: env.runId,
          proposedBy: actorFor(env),
        }).pipe(
          Effect.mapError(
            (failure) =>
              new StepFailed({
                message:
                  failure instanceof SuggestionInvalid
                    ? failure.message
                    : 'Could not open the Review card',
              }),
          ),
        )
        // A held proposal comes back as it stands: one already decided
        // answers now, and an open one is waited on whichever run opened it.
        if (proposed.status !== 'open')
          return { suggestionId: proposed.id, status: proposed.status }
        return yield* new StepWaiting({ suggestionId: proposed.id })
      }),
  }
}

/** A step entered with its own kind's capability and no other. */
function entered(
  s: ChainStep,
  input: Json,
  env: Env,
  tally: Tally,
  opened: string | null,
): Effect.Effect<Json, StepFailed | StepParked | StepWaiting> {
  switch (s.kind) {
    case 'fetch':
      return s
        .enter(input)
        .pipe(Effect.provideService(Reader, memberReader(env.member)))
    case 'decide':
      return s
        .enter(input)
        .pipe(Effect.provideService(Decider, deciderFor(env, tally)))
    case 'create':
      return s
        .enter(input)
        .pipe(Effect.provideService(Creator, creatorFor(env, tally)))
    case 'act':
      return s
        .enter(input)
        .pipe(Effect.provideService(Writer, { actor: actorFor(env) }))
    case 'ask':
      return s
        .enter(input)
        .pipe(Effect.provideService(Asker, askerFor(env, opened)))
  }
}

/** Whether the card is decided; an unreadable card counts as open. */
const decided = (suggestionId: string) =>
  Effect.tryPromise(() =>
    db
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(eq(suggestion.id, suggestionId)),
  ).pipe(
    Effect.map((rows) => (rows.at(0)?.status ?? 'open') !== 'open'),
    Effect.catch(() => Effect.succeed(false)),
  )

const LANE: Record<ChainStep['kind'], RunStepInput['tool']> = {
  fetch: null,
  decide: 'classify',
  create: 'synthesize',
  act: null,
  ask: null,
}

// ---------- the run ----------

type From = {
  index: number
  input: Json
  /** The card the step at `index` left the run waiting on, if it did. */
  opened: string | null
}

const drive = Effect.fn('chain.drive')(function* <TIn, TOut>(
  def: ChainDef<TIn, TOut>,
  env: Env,
  from: From,
): Effect.fn.Return<ChainOutcome<TOut>, RunWriteFailed> {
  const steps = def.chain.steps
  let input = from.input
  for (let index = from.index; index < steps.length; index++) {
    const s = steps[index]
    const tally: Tally = {
      model: null,
      tokensIn: null,
      tokensOut: null,
      tokensCached: null,
      credentialId: null,
    }
    const opened = index === from.index ? from.opened : null
    const result = yield* Effect.result(entered(s, input, env, tally, opened))
    const record = (
      outcome: ChainStepRecord['outcome'],
      extra: Partial<Pick<ChainStepRecord, 'output' | 'input'>>,
      outputRef: string | null,
    ) =>
      addStepProgram(env.runId, {
        tool: LANE[s.kind],
        inputRefs: [],
        outputRef,
        jobRunId: env.seam.jobRunId ?? null,
        ...tally,
        chainStep: { kind: s.kind, name: s.name, index, outcome, ...extra },
      })
    // Only a stopped first step holds the chain's input; any later one's
    // input is the output the step before it stored.
    const held = index === 0 ? { input } : {}
    const stop = (outcome: Exclude<RunOutcome, { status: 'done' }>) =>
      closeRunProgram(env.runId, outcome)
    if (result._tag === 'Success') {
      yield* record('done', { output: result.success }, null)
      input = result.success
      continue
    }
    const failure = result.failure
    switch (failure._tag) {
      case 'StepParked':
        yield* record('parked', held, null)
        yield* stop({ status: 'parked' })
        return {
          status: 'parked',
          runId: env.runId,
          at: index,
          message: failure.message,
        }
      case 'StepWaiting':
        // Still waiting on the card it opened before: nothing new to record.
        if (failure.suggestionId !== opened)
          yield* record(
            'waiting',
            held,
            suggestionOutputRef(failure.suggestionId),
          )
        yield* stop({ status: 'waiting' })
        // Decided before the run said it was waiting: that decision's wake
        // saw a running run and sent nothing, so this one sends it.
        if (yield* decided(failure.suggestionId))
          yield* wakeRunsOnCardsProgram([failure.suggestionId])
        return {
          status: 'waiting',
          runId: env.runId,
          at: index,
          suggestionId: failure.suggestionId,
        }
      case 'StepFailed':
        yield* record('failed', {}, null)
        yield* stop({ status: 'failed', error: failure.message })
        return {
          status: 'failed',
          runId: env.runId,
          at: index,
          error: failure.message,
        }
    }
  }
  const output = yield* Effect.result(
    readValue(def.chain.output, input, def.name),
  )
  if (output._tag === 'Failure') {
    yield* closeRunProgram(env.runId, {
      status: 'failed',
      error: output.failure.message,
    })
    return {
      status: 'failed',
      runId: env.runId,
      at: steps.length - 1,
      error: output.failure.message,
    }
  }
  yield* closeRunProgram(env.runId, { status: 'done' })
  return { status: 'done', runId: env.runId, output: output.success }
})

/** Runs `def` for its member from its first step, under a new run. */
export const runChainProgram = Effect.fn('runChain')(function* <TIn, TOut>(
  def: ChainDef<TIn, TOut>,
  start: ChainStart<TIn>,
  seam: ChainSeam = {},
): Effect.fn.Return<ChainOutcome<TOut>, RunWriteFailed | StepFailed> {
  const input = yield* storeValue(def.chain.input, start.input, def.name)
  const runId = yield* openRunProgram({
    task: def.name,
    entityId: start.entityId,
    startedBy: { type: 'user', id: start.member.id },
  })
  return yield* drive(
    def,
    { name: def.name, runId, member: start.member, seam },
    { index: 0, input, opened: null },
  )
})

/**
 * Where a stopped run picks up: its first step with no `done` record, that
 * step's input, and the card it was left waiting on. Null when the records
 * cannot say (no stored input for the step): the run is not resumable.
 */
function resumePoint(
  steps: ReadonlyArray<AiRunStep>,
  length: number,
): From | null {
  const done = new Map<number, Json>()
  // The latest stored first-step input, and the latest record of each step.
  let firstInput: Json | undefined
  const latest = new Map<number, AiRunStep>()
  for (const s of steps) {
    const r = s.chain_step
    if (r === undefined) continue
    latest.set(r.index, s)
    if (r.outcome === 'done' && r.output !== undefined)
      done.set(r.index, r.output)
    if (r.index === 0 && r.input !== undefined) firstInput = r.input
  }
  let index = 0
  while (index < length && done.has(index)) index++
  const input = index === 0 ? firstInput : done.get(index - 1)
  if (input === undefined) return null
  const last = latest.get(index)
  const opened =
    last?.chain_step?.outcome === 'waiting' && last.output_ref !== null
      ? suggestionOfOutputRef(last.output_ref)
      : null
  return { index, input, opened }
}

/**
 * Resumes a parked or waiting run of `def` from its first unfinished step,
 * as the member it was started for. Refused for any other run, and for one a
 * second resume already took.
 */
export const resumeChainProgram = Effect.fn('resumeChain')(function* <
  TIn,
  TOut,
>(
  def: ChainDef<TIn, TOut>,
  runId: string,
  seam: ChainSeam = {},
): Effect.fn.Return<
  ChainOutcome<TOut>,
  RunWriteFailed | ChainNotResumable | ChainReadFailed
> {
  const refused = (message: string) => new ChainNotResumable({ runId, message })
  const run = (yield* Effect.tryPromise({
    try: () =>
      db
        .select({
          task: aiRun.task,
          status: aiRun.status,
          startedByType: aiRun.startedByType,
          startedById: aiRun.startedById,
        })
        .from(aiRun)
        .where(eq(aiRun.id, runId)),
    catch: (cause) => new ChainReadFailed({ cause }),
  })).at(0)
  if (!run) return yield* refused('That run is gone')
  if (run.task !== def.name)
    return yield* refused(`That run is not a run of ${def.name}`)
  if (run.status !== 'parked' && run.status !== 'waiting')
    return yield* refused(`That run is ${run.status}, not stopped`)
  if (run.startedByType !== 'user' || run.startedById === null)
    return yield* refused(
      yield* failStopped(runId, 'That run acts for no member'),
    )
  if (seam.beforeReopen !== undefined) yield* seam.beforeReopen
  // The resume point is read from the steps the reopen hands back, never
  // from the read above: another resume may have run, and stopped again,
  // in between.
  const steps = yield* reopenRunProgram(runId)
  if (steps === null) return yield* refused('That run was resumed already')
  const from = resumePoint(steps, def.chain.steps.length)
  if (from === null) {
    const error = 'That run holds no input to resume'
    yield* closeRunProgram(runId, { status: 'failed', error })
    return yield* refused(error)
  }
  return yield* drive(
    def,
    { name: def.name, runId, member: { id: run.startedById }, seam },
    from,
  )
})

/**
 * A stopped run no resume can ever take, closed `failed` with `error`, so
 * nothing sends it again: one a newer run supersedes, too. Answers the
 * error; a run a resume already took is left to it.
 */
export const failStopped = Effect.fn('chain.failStopped')(function* (
  runId: string,
  error: string,
): Effect.fn.Return<string, RunWriteFailed> {
  if ((yield* reopenRunProgram(runId)) !== null)
    yield* closeRunProgram(runId, { status: 'failed', error })
  return error
})

/** A resume that knows only the run: its chain found by the run's task among `chains`. */
export const resumeRunProgram = Effect.fn('resumeRun')(function* (
  runId: string,
  chains: ReadonlyArray<ChainDef<unknown, unknown>> = APP_CHAINS,
  seam: ChainSeam = {},
): Effect.fn.Return<
  ChainOutcome<unknown>,
  RunWriteFailed | ChainNotResumable | ChainReadFailed
> {
  const task = (yield* Effect.tryPromise({
    try: () =>
      db.select({ task: aiRun.task }).from(aiRun).where(eq(aiRun.id, runId)),
    catch: (cause) => new ChainReadFailed({ cause }),
  })).at(0)?.task
  const def = chains.find((c) => c.name === task)
  if (def === undefined)
    return yield* new ChainNotResumable({
      runId,
      message: yield* failStopped(
        runId,
        'That run is of no chain the app runs',
      ),
    })
  return yield* resumeChainProgram(def, runId, seam)
})
