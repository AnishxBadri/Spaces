import { Option, Schema } from 'effect'
import { JSON_SCHEMA_DRAFT } from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { between, finite } from '@spaces/core/attributes/registry'

/**
 * A decision's shapes, pure: what `decideProgram` asks for and how it reads
 * the answer. A decision picks from options the app supplies and returns
 * nothing else, so the answer schema is generated here from the options and
 * nowhere else.
 * - The reader is lenient in the way every caller was: extra keys are
 *   ignored, a value of the wrong type makes the answer unreadable, and a
 *   string that is not an option is dropped with why, never a pick.
 * - A confidence is read when the model gives one; it is never required.
 * - The reason is a separate field, asked only with `withReason`.
 */

/** One of the options. */
export type OneOf<TOption extends string> = {
  kind: 'oneOf'
  options: ReadonlyArray<TOption>
}
/** Any of the options, most likely first, at most `max`. */
export type AnyOf<TOption extends string> = {
  kind: 'anyOf'
  options: ReadonlyArray<TOption>
  max: number
  min?: number
}
export type YesNo = { kind: 'yesNo' }
/** A score from 0 to 1. */
export type Score = { kind: 'score' }
/** One of the options for each of `count` numbered items, in one call. */
export type EachOneOf<TOption extends string> = {
  kind: 'each'
  count: number
  of: OneOf<TOption>
}

export type DecisionShape =
  OneOf<string> | AnyOf<string> | YesNo | Score | EachOneOf<string>

export const decision = {
  oneOf: <const TOption extends string>(
    options: ReadonlyArray<TOption>,
  ): OneOf<TOption> => ({ kind: 'oneOf', options }),
  anyOf: <const TOption extends string>(
    options: ReadonlyArray<TOption>,
    limits: { max: number; min?: number },
  ): AnyOf<TOption> => ({ kind: 'anyOf', options, ...limits }),
  yesNo: { kind: 'yesNo' } satisfies YesNo,
  score: { kind: 'score' } satisfies Score,
  each: <TOption extends string>(
    count: number,
    of: OneOf<TOption>,
  ): EachOneOf<TOption> => ({ kind: 'each', count, of }),
}

/** A pick, with the model's confidence in it when it gave one. */
export type Picked<TPick> = { pick: TPick; confidence?: number }

/**
 * What a shape answers. Unreadable, or nothing picked, is the empty form:
 * null for one pick, an empty list for many.
 */
export type AnswerOf<TShape> =
  TShape extends OneOf<infer TOption>
    ? Picked<TOption> | null
    : TShape extends AnyOf<infer TOption>
      ? ReadonlyArray<Picked<TOption>>
      : TShape extends YesNo
        ? Picked<boolean> | null
        : TShape extends Score
          ? Picked<number> | null
          : TShape extends EachOneOf<infer TOption>
            ? ReadonlyArray<Picked<TOption> & { n: number }>
            : never

/**
 * An answer left out, in the order the model gave it: not an option, named
 * twice, or past the shape's ceiling (`max`, or an item number not asked).
 */
export type DroppedPick = {
  value: string
  why: 'off-list' | 'repeat' | 'past-max'
}

export type DecisionReading<TShape> = {
  /** False when the answer was in no shape to be read at all. */
  readable: boolean
  answer: AnswerOf<TShape>
  dropped: ReadonlyArray<DroppedPick>
  /** The one-line reason, trimmed; absent when not asked for or left empty. */
  reason?: string
}

const REASON: JsonSchema = {
  type: 'string',
  description: 'One line: what in the context decided it.',
}
const CONFIDENCE: JsonSchema = { type: 'number', minimum: 0, maximum: 1 }

const distinct = (options: ReadonlyArray<string>) => [...new Set(options)]

const optionSchema = (options: ReadonlyArray<string>): JsonSchema => ({
  type: 'string',
  enum: distinct(options),
})

const pickItem = (
  options: ReadonlyArray<string>,
  extra: Record<string, JsonSchema> = {},
): JsonSchema => ({
  type: 'object',
  properties: { ...extra, pick: optionSchema(options), confidence: CONFIDENCE },
  required: [...Object.keys(extra), 'pick'],
  additionalProperties: false,
})

/** The JSON schema the model is held to; admits the options and nothing else. */
export function decisionJsonSchema(
  shape: DecisionShape,
  withReason: boolean,
): JsonSchema {
  const body = ((): Pick<JsonSchema, 'properties' | 'required'> => {
    switch (shape.kind) {
      case 'oneOf':
        return {
          properties: {
            pick: optionSchema(shape.options),
            confidence: CONFIDENCE,
          },
          required: ['pick'],
        }
      case 'anyOf':
        return {
          properties: {
            picks: {
              type: 'array',
              description: `Most likely first; at most ${String(shape.max)}. Empty when none fits.`,
              ...(shape.min === undefined ? {} : { minItems: shape.min }),
              maxItems: shape.max,
              items: pickItem(shape.options),
            },
          },
          required: ['picks'],
        }
      case 'yesNo':
        return {
          properties: { pick: { type: 'boolean' }, confidence: CONFIDENCE },
          required: ['pick'],
        }
      case 'score':
        return {
          properties: {
            pick: { type: 'number', minimum: 0, maximum: 1 },
            confidence: CONFIDENCE,
          },
          required: ['pick'],
        }
      case 'each':
        return {
          properties: {
            answers: {
              type: 'array',
              description: 'One answer per numbered item.',
              items: pickItem(shape.of.options, {
                n: { type: 'integer', minimum: 1, maximum: shape.count },
              }),
            },
          },
          required: ['answers'],
        }
    }
  })()
  return {
    $schema: JSON_SCHEMA_DRAFT,
    title: 'decision',
    type: 'object',
    properties: {
      ...body.properties,
      ...(withReason ? { reason: REASON } : {}),
    },
    required: [...(body.required ?? []), ...(withReason ? ['reason'] : [])],
    additionalProperties: false,
  }
}

const confidence = Schema.optional(Schema.Number.check(finite, between(0, 1)))
const reason = Schema.optional(Schema.String)

const readOne = Schema.decodeUnknownOption(
  Schema.Struct({ pick: Schema.String, confidence, reason }),
)
const readMany = Schema.decodeUnknownOption(
  Schema.Struct({
    picks: Schema.Array(Schema.Struct({ pick: Schema.String, confidence })),
    reason,
  }),
)
const readYesNo = Schema.decodeUnknownOption(
  Schema.Struct({ pick: Schema.Boolean, confidence, reason }),
)
const readScore = Schema.decodeUnknownOption(
  Schema.Struct({
    pick: Schema.Number.check(finite, between(0, 1)),
    confidence,
    reason,
  }),
)
const readEach = Schema.decodeUnknownOption(
  Schema.Struct({
    answers: Schema.Array(
      Schema.Struct({ n: Schema.Number, pick: Schema.String, confidence }),
    ),
    reason,
  }),
)

const withConfidence = <TPick>(
  pick: TPick,
  c: number | undefined,
): Picked<TPick> => (c === undefined ? { pick } : { pick, confidence: c })

const trimmed = (said: string | undefined, asked: boolean) => {
  const line = asked ? (said?.trim() ?? '') : ''
  return line === '' ? {} : { reason: line }
}

/** The option a model's string names, held to exact equality. */
const optionNamed = <TOption extends string>(
  options: ReadonlyArray<TOption>,
  value: string,
): TOption | undefined => options.find((o) => o === value)

const unreadable = <TShape>(
  answer: AnswerOf<TShape>,
): DecisionReading<TShape> => ({ readable: false, answer, dropped: [] })

/** One shape's reading of the model's raw answer. */
export function readDecision<TOption extends string>(
  shape: OneOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<OneOf<TOption>>
export function readDecision<TOption extends string>(
  shape: AnyOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<AnyOf<TOption>>
export function readDecision(
  shape: YesNo,
  output: unknown,
  withReason: boolean,
): DecisionReading<YesNo>
export function readDecision(
  shape: Score,
  output: unknown,
  withReason: boolean,
): DecisionReading<Score>
export function readDecision<TOption extends string>(
  shape: EachOneOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<EachOneOf<TOption>>
export function readDecision(
  shape: DecisionShape,
  output: unknown,
  withReason: boolean,
): DecisionReading<DecisionShape>
export function readDecision(
  shape: DecisionShape,
  output: unknown,
  withReason: boolean,
): DecisionReading<DecisionShape> {
  switch (shape.kind) {
    case 'oneOf':
      return readOneOf(shape, output, withReason)
    case 'anyOf':
      return readAnyOf(shape, output, withReason)
    case 'yesNo':
      return readYesNoAnswer(output, withReason)
    case 'score':
      return readScoreAnswer(output, withReason)
    case 'each':
      return readEachOneOf(shape, output, withReason)
  }
}

function readOneOf<TOption extends string>(
  shape: OneOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<OneOf<TOption>> {
  const read = Option.getOrNull(readOne(output))
  if (read === null) return unreadable<OneOf<TOption>>(null)
  const found = optionNamed(shape.options, read.pick)
  return {
    readable: true,
    answer: found === undefined ? null : withConfidence(found, read.confidence),
    dropped: found === undefined ? [{ value: read.pick, why: 'off-list' }] : [],
    ...trimmed(read.reason, withReason),
  }
}

function readAnyOf<TOption extends string>(
  shape: AnyOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<AnyOf<TOption>> {
  const read = Option.getOrNull(readMany(output))
  if (read === null) return unreadable<AnyOf<TOption>>([])
  const picks: Array<Picked<TOption>> = []
  const dropped: Array<DroppedPick> = []
  // Every option named so far, past the ceiling too: naming one again is a
  // repeat wherever the first one landed.
  const named = new Set<string>()
  for (const p of read.picks) {
    const found = optionNamed(shape.options, p.pick)
    if (found === undefined) dropped.push({ value: p.pick, why: 'off-list' })
    else if (named.has(found)) dropped.push({ value: p.pick, why: 'repeat' })
    else {
      named.add(found)
      if (picks.length >= shape.max)
        dropped.push({ value: p.pick, why: 'past-max' })
      else picks.push(withConfidence(found, p.confidence))
    }
  }
  return {
    readable: true,
    answer: picks,
    dropped,
    ...trimmed(read.reason, withReason),
  }
}

function readEachOneOf<TOption extends string>(
  shape: EachOneOf<TOption>,
  output: unknown,
  withReason: boolean,
): DecisionReading<EachOneOf<TOption>> {
  const read = Option.getOrNull(readEach(output))
  if (read === null) return unreadable<EachOneOf<TOption>>([])
  const answers: Array<Picked<TOption> & { n: number }> = []
  const dropped: Array<DroppedPick> = []
  for (const a of read.answers) {
    const found = optionNamed(shape.of.options, a.pick)
    if (!Number.isInteger(a.n) || a.n < 1 || a.n > shape.count)
      dropped.push({ value: String(a.n), why: 'past-max' })
    else if (found === undefined)
      dropped.push({ value: a.pick, why: 'off-list' })
    else if (answers.some((k) => k.n === a.n))
      dropped.push({ value: a.pick, why: 'repeat' })
    else answers.push({ n: a.n, ...withConfidence(found, a.confidence) })
  }
  return {
    readable: true,
    answer: answers,
    dropped,
    ...trimmed(read.reason, withReason),
  }
}

function readYesNoAnswer(
  output: unknown,
  withReason: boolean,
): DecisionReading<YesNo> {
  const read = Option.getOrNull(readYesNo(output))
  if (read === null) return unreadable<YesNo>(null)
  return {
    readable: true,
    answer: withConfidence(read.pick, read.confidence),
    dropped: [],
    ...trimmed(read.reason, withReason),
  }
}

function readScoreAnswer(
  output: unknown,
  withReason: boolean,
): DecisionReading<Score> {
  const read = Option.getOrNull(readScore(output))
  if (read === null) return unreadable<Score>(null)
  return {
    readable: true,
    answer: withConfidence(read.pick, read.confidence),
    dropped: [],
    ...trimmed(read.reason, withReason),
  }
}
