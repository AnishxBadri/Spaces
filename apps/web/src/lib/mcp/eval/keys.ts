import type { LlmProvider } from '#/lib/ai/providers/ids'

/**
 * The environment variables the eval runner reads a model key from, apart
 * from everything that opens the database, so the runner can refuse before
 * it prepares one.
 */

/** Each cloud provider's variable, in the order tried. */
const KEY_VARIABLES = [
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['openai', 'OPENAI_API_KEY'],
  ['google', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  ['openrouter', 'OPENROUTER_API_KEY'],
] as const satisfies ReadonlyArray<readonly [LlmProvider, string]>

const [first, ...others] = KEY_VARIABLES.map(([, variable]) => variable)

/** What the runner says, and all it says, when it has no model to ask. */
export const NO_KEY_SENTENCE = `No model key is set: set ${first} (or ${others.join(', ')}) to an API key and run again.`

/** The first key the environment holds, and whose it is. */
export function keyFromEnv(env: {
  readonly [name: string]: string | undefined
}): { provider: LlmProvider; variable: string; secret: string } | null {
  for (const [provider, variable] of KEY_VARIABLES) {
    const secret = env[variable]?.trim() ?? ''
    if (secret !== '') return { provider, variable, secret }
  }
  return null
}
