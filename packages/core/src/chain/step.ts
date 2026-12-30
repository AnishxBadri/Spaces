import { Context, Effect, Schema } from 'effect'
import type { ContextItem } from '../context/types'
import type {
  AnyOf,
  DecisionReading,
  DecisionShape,
  EachOneOf,
  OneOf,
  Score,
  YesNo,
} from '../ai/decision'
import type { ResolvedSensitivity } from '../ai/sensitivity'
import { jsonValue } from '../json'
import type { Json } from '../json'
import type {
  AssembleOptions,
  AssembleResult,
} from '../writes/context/assemble'
import type { RecordKind } from '../writes/suggestions/propose'
import type { ChainActor } from './actor'

/**
 * A step of a chain, and the chain. A step is one of five kinds, and its kind
 * fixes which capability its body is handed: the body is an Effect whose only
 * service is the kind's capability, and whose failures are the kind's, so a
 * `fetch` body that asks for the `Writer`, or parks, does not compile.
 * - `fetch` → `Reader`: the record's context, read as the chain's member.
 * - `decide` → `Decider`: `decideProgram` and nothing else.
 * - `create` → `Creator`: the writing lane, answering text.
 * - `act` → `Writer`: the chain's actor, for the app's own writers; no model.
 * - `ask` → `Asker`: one Review card, answered only once it is decided.
 * The runner provides exactly the kind's capability, never another.
 *
 * What the type does not hold: a body may still call a program that needs
 * no service (a writer such as `setValuesEffect`, `proposeProgram`, a query)
 * directly. The member and the chain's actor reach a body only through its
 * capability, so such a call has no member to act as; keeping it out of a
 * fetch or decide body is review's job, not the compiler's.
 *
 * Each step names the schemas of its input and output. The compiler holds
 * one step's output to the next step's input (`chain`); the schemas are
 * what a step's output is stored as in the run and read back by on resume.
 */

export type StepKind = 'fetch' | 'decide' | 'create' | 'act' | 'ask'

// ---------- what a body may fail with ----------

/** A step that could not finish; the run fails with this sentence. */
export class StepFailed extends Schema.TaggedError<StepFailed>()('StepFailed', {
  message: Schema.String,
}) {}

/** The AI cap refused a model call; the run parks and resumes here. */
export class StepParked extends Schema.TaggedError<StepParked>()('StepParked', {
  message: Schema.String,
  /** When the cap resets, ISO; null for a cap that never does. */
  resetsAt: Schema.NullOr(Schema.String),
}) {}

/** The step's Review card is open; the run waits and resumes here. */
export class StepWaiting extends Schema.TaggedError<StepWaiting>()(
  'StepWaiting',
  { suggestionId: Schema.String },
) {}

// ---------- the capabilities ----------

/** What a fetch reads the record's context with; the member is the runner's. */
export type ReadOptions = Omit<AssembleOptions, 'user' | 'asOf'>

/** A `fetch` body's one service: reads made with the chain member's access. */
export class Reader extends Context.Service<
  Reader,
  {
    /** The member every read is made as. */
    readonly member: { readonly id: string }
    /** The record's context, holding only what the member may read. */
    readonly context: (
      entityId: string,
      opts: ReadOptions,
    ) => Effect.Effect<AssembleResult, StepFailed>
    /** The record's sensitivity, resolved live. */
    readonly sensitivity: (
      entityId: string,
    ) => Effect.Effect<ResolvedSensitivity, StepFailed>
  }
>()('spaces/core/chain/Reader') {}

/** What a model step sends beside its question; the caller and run are the runner's. */
export type ModelStepOptions = {
  /** Context items rendered before the question. */
  items?: ReadonlyArray<ContextItem>
  sensitivity: ResolvedSensitivity
  budgetChars: number
  instructions: string
  shared?: string
  maxOutputTokens?: number
}

export type DecideStepOptions = ModelStepOptions & { withReason?: boolean }

type DecideFailure = StepFailed | StepParked

/** A decision's reading, with the model that gave it (what a reason names). */
export type Decision<TShape> = DecisionReading<TShape> & {
  readonly model: string
}

/** `decideProgram`'s overloads, with the runner's caller and run filled in. */
export interface Decide {
  <TOption extends string>(
    question: string,
    shape: OneOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<OneOf<TOption>>, DecideFailure>
  <TOption extends string>(
    question: string,
    shape: AnyOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<AnyOf<TOption>>, DecideFailure>
  (
    question: string,
    shape: YesNo,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<YesNo>, DecideFailure>
  (
    question: string,
    shape: Score,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<Score>, DecideFailure>
  <TOption extends string>(
    question: string,
    shape: EachOneOf<TOption>,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<EachOneOf<TOption>>, DecideFailure>
  (
    question: string,
    shape: DecisionShape,
    opts: DecideStepOptions,
  ): Effect.Effect<Decision<DecisionShape>, DecideFailure>
}

/** A `decide` body's one service. */
export class Decider extends Context.Service<
  Decider,
  { readonly decide: Decide }
>()('spaces/core/chain/Decider') {}

/** A `create` body's one service: open text on the writing lane. */
export class Creator extends Context.Service<
  Creator,
  {
    readonly create: (
      subject: string,
      opts: ModelStepOptions,
    ) => Effect.Effect<string, StepFailed | StepParked>
  }
>()('spaces/core/chain/Creator') {}

/**
 * An `act` body's one service: the actor every write names, the member with
 * the chain as the means. The body hands it to the app's own writers.
 */
export class Writer extends Context.Service<
  Writer,
  { readonly actor: ChainActor }
>()('spaces/core/chain/Writer') {}

/** The Review card an `ask` step opens: a suggestion on a record. */
export type AskCard = {
  entityId: string
  kind: RecordKind
  payload: Json
  rationale?: string
  refs?: Array<string>
}

/** How the card was decided. */
export type AskAnswer = {
  suggestionId: string
  status: 'accepted' | 'rejected'
}

/** An `ask` body's one service; one card per step. */
export class Asker extends Context.Service<
  Asker,
  {
    /**
     * Opens the card and fails `StepWaiting`; once the card is decided, the
     * resumed step's same call answers how.
     */
    readonly ask: (
      card: AskCard,
    ) => Effect.Effect<AskAnswer, StepFailed | StepWaiting>
  }
>()('spaces/core/chain/Asker') {}

/** Each kind's capability and what its body may fail with. */
type Kinds = {
  fetch: { r: Reader; e: StepFailed }
  decide: { r: Decider; e: StepFailed | StepParked }
  create: { r: Creator; e: StepFailed | StepParked }
  act: { r: Writer; e: StepFailed }
  ask: { r: Asker; e: StepFailed | StepWaiting }
}

export type CapabilityOf<TKind extends StepKind> = Kinds[TKind]['r']
export type FailureOf<TKind extends StepKind> = Kinds[TKind]['e']

// ---------- the step ----------

/** A schema a step's value is stored and read back by: no services. */
export type StepSchema<TValue> = Schema.Codec<TValue, unknown>

type StepOfKind<TKind extends StepKind, TIn, TOut> = {
  readonly kind: TKind
  readonly name: string
  readonly input: StepSchema<TIn>
  readonly output: StepSchema<TOut>
  readonly run: (
    input: TIn,
  ) => Effect.Effect<TOut, FailureOf<TKind>, CapabilityOf<TKind>>
}

export type Step<TIn, TOut> =
  | StepOfKind<'fetch', TIn, TOut>
  | StepOfKind<'decide', TIn, TOut>
  | StepOfKind<'create', TIn, TOut>
  | StepOfKind<'act', TIn, TOut>
  | StepOfKind<'ask', TIn, TOut>

type Io<TIn, TOut> = {
  readonly input: StepSchema<TIn>
  readonly output: StepSchema<TOut>
}

const stepOf =
  <TKind extends StepKind>(kind: TKind) =>
  <TIn, TOut>(
    name: string,
    io: Io<TIn, TOut>,
    run: (
      input: TIn,
    ) => Effect.Effect<TOut, FailureOf<TKind>, CapabilityOf<TKind>>,
  ): StepOfKind<TKind, TIn, TOut> => ({ kind, name, ...io, run })

/** The five constructors; a body reaching past its kind's capability is a type error. */
export const step = {
  fetch: stepOf('fetch'),
  decide: stepOf('decide'),
  create: stepOf('create'),
  act: stepOf('act'),
  ask: stepOf('ask'),
}

// ---------- the chain ----------

type Entered<TKind extends StepKind> = {
  readonly kind: TKind
  readonly name: string
  /** Reads the stored input, runs the body, answers the output as stored. */
  readonly enter: (
    stored: unknown,
  ) => Effect.Effect<Json, FailureOf<TKind>, CapabilityOf<TKind>>
}

/** A step as the runner holds it: entered from stored JSON, answering stored JSON. */
export type ChainStep =
  | Entered<'fetch'>
  | Entered<'decide'>
  | Entered<'create'>
  | Entered<'act'>
  | Entered<'ask'>

/** A chain's input and output types, and its steps in order. */
export type Chain<TIn, TOut> = {
  readonly input: StepSchema<TIn>
  readonly output: StepSchema<TOut>
  readonly steps: ReadonlyArray<ChainStep>
}

/** A stored value that no longer reads as the step's schema: the code changed under a run. */
const unreadable = (name: string, which: 'input' | 'output') => () =>
  new StepFailed({
    message: `The ${which} stored for the step "${name}" no longer reads`,
  })

const toStored = <TValue>(
  schema: StepSchema<TValue>,
  value: TValue,
): Effect.Effect<Json, Schema.SchemaError> =>
  Schema.encodeEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.flatMap((encoded) => Schema.decodeUnknownEffect(jsonValue)(encoded)),
  )

const fromStored = <TValue>(
  schema: StepSchema<TValue>,
  stored: unknown,
): Effect.Effect<TValue, Schema.SchemaError> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(schema))(stored)

/** A value as a step's schema stores it; the runner stores a chain's input so. */
export const storeValue = <TValue>(
  schema: StepSchema<TValue>,
  value: TValue,
  name: string,
): Effect.Effect<Json, StepFailed> =>
  toStored(schema, value).pipe(Effect.mapError(unreadable(name, 'input')))

/** A stored value read back by a step's schema. */
export const readValue = <TValue>(
  schema: StepSchema<TValue>,
  stored: unknown,
  name: string,
): Effect.Effect<TValue, StepFailed> =>
  fromStored(schema, stored).pipe(Effect.mapError(unreadable(name, 'output')))

function entered<TKind extends StepKind, TIn, TOut>(
  s: StepOfKind<TKind, TIn, TOut>,
): Entered<TKind> {
  return {
    kind: s.kind,
    name: s.name,
    enter: (stored) =>
      readValue(s.input, stored, s.name).pipe(
        Effect.flatMap(s.run),
        Effect.flatMap((out) =>
          toStored(s.output, out).pipe(
            Effect.mapError(unreadable(s.name, 'output')),
          ),
        ),
      ),
  }
}

function enter<TIn, TOut>(s: Step<TIn, TOut>): ChainStep {
  switch (s.kind) {
    case 'fetch':
      return entered(s)
    case 'decide':
      return entered(s)
    case 'create':
      return entered(s)
    case 'act':
      return entered(s)
    case 'ask':
      return entered(s)
  }
}

/**
 * Steps in order, each one's output the next one's input: a chain whose
 * steps do not fit is a type error at the step that does not.
 */
export function chain<TFirst, TSecond>(
  s1: Step<TFirst, TSecond>,
): Chain<TFirst, TSecond>
export function chain<TFirst, TSecond, TThird>(
  s1: Step<TFirst, TSecond>,
  s2: Step<TSecond, TThird>,
): Chain<TFirst, TThird>
export function chain<TFirst, TSecond, TThird, TFourth>(
  s1: Step<TFirst, TSecond>,
  s2: Step<TSecond, TThird>,
  s3: Step<TThird, TFourth>,
): Chain<TFirst, TFourth>
export function chain<TFirst, TSecond, TThird, TFourth, TFifth>(
  s1: Step<TFirst, TSecond>,
  s2: Step<TSecond, TThird>,
  s3: Step<TThird, TFourth>,
  s4: Step<TFourth, TFifth>,
): Chain<TFirst, TFifth>
export function chain<TFirst, TSecond, TThird, TFourth, TFifth, TSixth>(
  s1: Step<TFirst, TSecond>,
  s2: Step<TSecond, TThird>,
  s3: Step<TThird, TFourth>,
  s4: Step<TFourth, TFifth>,
  s5: Step<TFifth, TSixth>,
): Chain<TFirst, TSixth>
export function chain<
  TFirst,
  TSecond,
  TThird,
  TFourth,
  TFifth,
  TSixth,
  TSeventh,
>(
  s1: Step<TFirst, TSecond>,
  s2: Step<TSecond, TThird>,
  s3: Step<TThird, TFourth>,
  s4: Step<TFourth, TFifth>,
  s5: Step<TFifth, TSixth>,
  s6: Step<TSixth, TSeventh>,
): Chain<TFirst, TSeventh>
export function chain(
  first: Step<unknown, unknown>,
  ...rest: ReadonlyArray<Step<unknown, unknown>>
): Chain<unknown, unknown> {
  const last = rest.at(-1) ?? first
  return {
    input: first.input,
    output: last.output,
    steps: [first, ...rest].map(enter),
  }
}

/** A chain the app runs, by the name its run is listed and resumed under. */
export type ChainDef<TIn, TOut> = {
  /** The run's task: what the Usage page lists it as, and how resume finds it. */
  readonly name: string
  readonly chain: Chain<TIn, TOut>
}
