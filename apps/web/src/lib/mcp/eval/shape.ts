import { Schema } from 'effect'

/**
 * One question of an eval set, as a JSON set file holds it: the demo set in
 * the repo and the owner's own set outside it share this shape.
 * - `facts`: what a good answer contains, each a literal; a list is one fact
 *   any of whose spellings counts ("2" or "two").
 * - `tools`: what a good answer is expected to call. A hint for reading a
 *   failure, never scored; a question one of whose tools the token is not
 *   listed is skipped.
 * - `forbidden`: what a good answer must not say: a company from the wrong
 *   space, an invented number.
 */
export const EvalQuestion = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1)),
  facts: Schema.Array(
    Schema.Union([
      Schema.String.check(Schema.isMinLength(1)),
      Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
        Schema.isMinLength(1),
      ),
    ]),
  ),
  tools: Schema.Array(Schema.String),
  forbidden: Schema.optional(Schema.Array(Schema.String)),
})
export type EvalQuestion = typeof EvalQuestion.Type

/** A set file: a JSON array of questions. */
export const EvalSet = Schema.Array(EvalQuestion).check(Schema.isMinLength(1))
export type EvalSet = typeof EvalSet.Type
