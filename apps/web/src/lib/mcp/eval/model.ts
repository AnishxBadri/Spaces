import { Effect } from 'effect'
import type { LanguageModel } from 'ai'
import { aiRouteProgram } from '#/lib/ai/route'
import { languageModelFor, resolveLanguageModel } from '#/lib/ai/providers'
import { PROVIDERS } from '#/lib/ai/providers/ids'
import { keyFromEnv } from './keys'

/**
 * The model the eval asks with.
 * - A database that routes Ask's lane (an owner's own, with `--database-url`)
 *   answers with that route and its saved key, resolved as Ask resolves them.
 * - Otherwise, the demo database among them, a key from the environment, with
 *   that provider's default model. The app itself never reads these
 *   variables; only this runner does.
 */

export type EvalModel = { model: LanguageModel; label: string }

/** The first key the environment holds, as that provider's default model. */
export function keyedModel(env: {
  readonly [name: string]: string | undefined
}): EvalModel | null {
  const key = keyFromEnv(env)
  if (key === null) return null
  const modelId = PROVIDERS[key.provider].defaultModel
  return {
    model: languageModelFor(
      key.provider,
      { secret: key.secret, meta: {} },
      modelId,
    ),
    label: `${key.provider}/${modelId}, keyed from ${key.variable}`,
  }
}

/**
 * The database's own route for Ask's lane at normal sensitivity, with the
 * key the vault resolves for `userId`; null when it routes none or holds no
 * key for it.
 */
export const routedModelProgram = Effect.fn('routedEvalModel')(function* (
  userId: string,
): Effect.fn.Return<EvalModel | null> {
  return yield* aiRouteProgram('synthesize', 'normal').pipe(
    Effect.flatMap((target) =>
      resolveLanguageModel(target.provider, {
        modelId: target.model,
        userId,
      }).pipe(
        Effect.map(({ model }) => ({
          model,
          label: `${target.provider}/${target.model}, the workspace’s own route`,
        })),
      ),
    ),
    Effect.orElseSucceed(() => null),
  )
})
