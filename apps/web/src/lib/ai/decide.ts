import { Effect } from 'effect'
import type { ContextItem } from '@spaces/core/context/types'
import { completeProgram } from './complete'
import type {
  CompleteFailure,
  CompleteOptions,
  CompleteResult,
} from './complete'
import { decisionJsonSchema, readDecision } from '@spaces/core/ai/decision'
import type {
  AnyOf,
  DecisionReading,
  DecisionShape,
  EachOneOf,
  OneOf,
  Score,
  YesNo,
} from '@spaces/core/ai/decision'

/**
 * `decideProgram(question, shape, opts)`: a decision on the `classify` lane.
 * The answer schema is generated from the shape's options and admits nothing
 * else; the result is the typed pick, a confidence when the model gave one,
 * and, only with `withReason`, a one-line reason beside the pick. This is the
 * one caller of `completeProgram('classify', …)` that sends an answer schema.
 * - Sensitivity, the cap, the usage row and the mandate (sent as `shared` by
 *   a judging caller) behave as `completeProgram`'s do.
 * - The reason may be empty: a provider that serves decisions only leaves it
 *   so, and the caller shows its evidence instead.
 */

export type DecideOptions = Omit<CompleteOptions, 'subject'> & {
  /** Context items rendered before the question, as `completeProgram`'s. */
  items?: ReadonlyArray<ContextItem>
  /** Ask for a one-line reason beside the pick. */
  withReason?: boolean
}

/** A decision's reading, with the call it came from (for the run's step). */
export type Decided<TShape> = DecisionReading<TShape> & { call: CompleteResult }

type Decide<TShape> = Effect.Effect<Decided<TShape>, CompleteFailure>

export function decideProgram<TOption extends string>(
  question: string,
  shape: OneOf<TOption>,
  opts: DecideOptions,
): Decide<OneOf<TOption>>
export function decideProgram<TOption extends string>(
  question: string,
  shape: AnyOf<TOption>,
  opts: DecideOptions,
): Decide<AnyOf<TOption>>
export function decideProgram(
  question: string,
  shape: YesNo,
  opts: DecideOptions,
): Decide<YesNo>
export function decideProgram(
  question: string,
  shape: Score,
  opts: DecideOptions,
): Decide<Score>
export function decideProgram<TOption extends string>(
  question: string,
  shape: EachOneOf<TOption>,
  opts: DecideOptions,
): Decide<EachOneOf<TOption>>
export function decideProgram(
  question: string,
  shape: DecisionShape,
  opts: DecideOptions,
): Decide<DecisionShape>
export function decideProgram(
  question: string,
  shape: DecisionShape,
  opts: DecideOptions,
): Decide<DecisionShape> {
  return decideCall(question, shape, opts)
}

const decideCall = Effect.fn('decide')(function* (
  question: string,
  shape: DecisionShape,
  opts: DecideOptions,
): Effect.fn.Return<Decided<DecisionShape>, CompleteFailure> {
  const { items = [], withReason = false, ...complete } = opts
  const call = yield* completeProgram(
    'classify',
    items,
    decisionJsonSchema(shape, withReason),
    { ...complete, subject: question },
  )
  const output = call.output.kind === 'object' ? call.output.object : undefined
  return { ...readDecision(shape, output, withReason), call }
})
