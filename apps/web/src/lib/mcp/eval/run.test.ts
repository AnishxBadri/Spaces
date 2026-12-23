import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApiTokenProgram } from '#/lib/tokens/store'
import { slowDownSentence } from '../call-log'
import { connectEvalClient } from './client'
import type { EvalClient } from './client'
import { runQuestion, slowDownWaitMs } from './run'
import { outcomeLine } from './score'
import { EVAL_OWNER, seedEvalDatabaseProgram } from './seed'

/**
 * The runner's loop without a model key: a scripted model is handed the
 * token's tool list, calls one tool through the real `handleMcpRequest`,
 * reads what came back and answers from it; the answer is scored and the
 * line printed. The plumbing a real run uses, end to end.
 */

const usage = {
  inputTokens: {
    total: 30,
    noCache: 30,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 7, text: 7, reasoning: undefined },
}

/**
 * Calls `toolName` once, then answers with the location it read — so a
 * pass proves the tool's output reached the model through the loop.
 */
function scriptedModel(toolName: string, input: unknown) {
  const seen: { tools: Array<string> } = { tools: [] }
  const model = new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: async (options) => {
      seen.tools = (options.tools ?? []).map((t) => t.name)
      // Every tool result handed back so far, as text.
      const read = options.prompt.flatMap((message) =>
        message.role === 'tool'
          ? message.content.flatMap((part) =>
              part.type === 'tool-result' && part.output.type === 'text'
                ? [part.output.value]
                : [],
            )
          : [],
      )
      if (read.length === 0)
        return {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName,
              input: JSON.stringify(input),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_use' },
          usage,
          warnings: [],
        }
      const location = /"slug":"location"[^}]*"value":"([^"]+)"/.exec(
        read.join('\n'),
      )
      return {
        content: [
          {
            type: 'text',
            text: `It is based in ${location?.at(1) ?? 'an unknown place'}.`,
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      }
    },
  })
  return { model, seen }
}

let client: EvalClient

beforeAll(async () => {
  await Effect.runPromise(seedEvalDatabaseProgram())
  const { token } = await Effect.runPromise(
    createApiTokenProgram({ userId: EVAL_OWNER.id, name: 'eval loop' }),
  )
  client = await connectEvalClient(token)
  return () => client.close()
})

describe('the eval loop', () => {
  it('hands the model the token’s tools, calls one through the server, and scores the answer', async () => {
    const { model, seen } = scriptedModel('get_record', { id: 'LiquidStack' })
    const transcript = await runQuestion(
      client,
      model,
      {
        question: 'Where is LiquidStack based?',
        facts: ['Texas'],
        tools: ['get_record'],
        forbidden: ['Barcelona'],
      },
      2,
    )
    expect(seen.tools).toEqual(client.tools.map((t) => t.name))
    expect(transcript.answer).toBe('It is based in Texas.')
    expect(transcript.calls.map((c) => c.tool)).toEqual(['get_record'])
    expect(transcript.calls.at(0)?.isError).toBe(false)
    const outcome = transcript.outcome
    expect(outcome.verdict).toBe('pass')
    if (outcome.verdict !== 'pass') return
    expect(outcome.chars).toBe(transcript.calls.at(0)?.text.length)
    expect(outcomeLine(outcome)).toBe(
      `PASS  2  Where is LiquidStack based?  — get_record; read ${String(outcome.chars)} chars`,
    )
  })

  it('fails an answer missing a fact, and names it', async () => {
    const { model } = scriptedModel('get_record', { id: 'Submer' })
    const { outcome } = await runQuestion(
      client,
      model,
      {
        question: 'Where is LiquidStack based?',
        facts: ['Texas'],
        tools: ['get_record'],
      },
      1,
    )
    expect(outcome.verdict).toBe('fail')
    expect(outcomeLine(outcome)).toContain('missing "Texas"')
  })

  it('skips a question whose tool the server does not list, without asking the model', async () => {
    const { model } = scriptedModel('get_record', { id: 'Submer' })
    const { outcome } = await runQuestion(
      client,
      model,
      { question: 'What is due?', facts: ['none'], tools: ['list_nothing'] },
      7,
    )
    expect(outcome).toEqual({
      verdict: 'skip',
      n: 7,
      question: 'What is due?',
      reason: 'the server lists no list_nothing',
    })
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('waits out a "slow down" refusal and calls again, never showing the model the refusal', async () => {
    const refusal = slowDownSentence(120, 4_000)
    let refused = false
    const limited: EvalClient = {
      ...client,
      call: async (name, args) => {
        if (refused) return client.call(name, args)
        refused = true
        return { text: refusal, isError: true }
      },
    }
    const waits: Array<number> = []
    const { model } = scriptedModel('get_record', { id: 'LiquidStack' })
    const transcript = await runQuestion(
      limited,
      model,
      { question: 'Where is LiquidStack based?', facts: ['Texas'], tools: [] },
      1,
      { sleep: async (ms) => void waits.push(ms) },
    )
    expect(waits).toEqual([4_000])
    expect(transcript.calls.at(0)?.waitedMs).toBe(4_000)
    expect(transcript.calls.at(0)?.text).not.toContain('Slow down')
    expect(transcript.outcome.verdict).toBe('pass')
  })

  it('reads the wait from the server’s own sentence', () => {
    expect(
      slowDownWaitMs({ text: slowDownSentence(120, 1_000), isError: true }),
    ).toBe(1_000)
    expect(
      slowDownWaitMs({ text: slowDownSentence(120, 30_000), isError: true }),
    ).toBe(30_000)
    expect(slowDownWaitMs({ text: 'Slow down: fine', isError: false })).toBe(
      null,
    )
  })
})
