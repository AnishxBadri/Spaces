import { Effect, Schema } from 'effect'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApiTokenProgram } from '#/lib/tokens/store'
import { connectEvalClient } from './client'
import type { EvalClient } from './client'
import { demoSet } from './demo-set'
import { says } from './score'
import { EVAL_OWNER, seedEvalDatabaseProgram } from './seed'
import { EvalSet } from './shape'

/**
 * The demo set is true of the demo seed: each question's facts are found in
 * what the tools answer over it, through the door a real client takes, and
 * nothing it forbids is. No model runs here.
 */

let client: EvalClient
const questions = demoSet()

beforeAll(async () => {
  await Effect.runPromise(seedEvalDatabaseProgram())
  const { token } = await Effect.runPromise(
    createApiTokenProgram({ userId: EVAL_OWNER.id, name: 'eval proof' }),
  )
  client = await connectEvalClient(token)
  return () => client.close()
})

describe('the demo question set', () => {
  it('is about thirty questions, in the shape a set file has', () => {
    expect(questions.length).toBeGreaterThanOrEqual(25)
    expect(questions.length).toBeLessThanOrEqual(40)
    expect(() => Schema.decodeUnknownSync(EvalSet)(questions)).not.toThrow()
  })

  it('names only tools the server lists', () => {
    const listed = new Set(client.tools.map((t) => t.name))
    for (const q of questions)
      for (const tool of [...q.tools, ...q.proof.calls.map((c) => c.tool)])
        expect(listed, `${q.question} names ${tool}`).toContain(tool)
  })

  // In order: the Review question must run before the two that propose.
  it.each(questions.map((q, i) => [i + 1, q] as const))(
    'question %i is answered by the tools over the demo seed',
    async (_n, q) => {
      const outputs: Array<string> = []
      for (const call of q.proof.calls) {
        const result = await client.call(call.tool, call.args)
        expect(result.isError, `${call.tool}: ${result.text}`).toBe(false)
        outputs.push(result.text)
      }
      const read = outputs.join('\n')
      if (q.proof.holds === undefined)
        for (const fact of q.facts) {
          const spellings = typeof fact === 'string' ? [fact] : fact
          expect(
            spellings.some((s) => says(read, s)),
            `"${spellings.join(' / ')}" in ${read}`,
          ).toBe(true)
        }
      else
        for (const literal of q.proof.holds)
          expect(read, q.question).toContain(literal)
      for (const f of q.forbidden ?? [])
        expect(says(read, f), `"${f}" in ${read}`).toBe(false)
    },
  )
})
