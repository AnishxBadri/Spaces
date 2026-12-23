import { generateText, isStepCount, jsonSchema, tool } from 'ai'
import type { LanguageModel, ToolSet } from 'ai'
import type { CallResult, EvalClient } from './client'
import { scoreAnswer } from './score'
import type { Outcome } from './score'
import type { EvalQuestion } from './shape'

/**
 * The eval's loop: each question to a model that has this server's tools
 * and nothing else — the token's `tools/list`, each call made through the
 * client to `handleMcpRequest` — then the answer scored by its facts.
 */

/** Model steps per question: enough to map, search, read and answer. */
export const EVAL_MAX_STEPS = 12

/** What a person running the eval sees as the system part, after the server's own note. */
const FRAMING =
  'You are an assistant connected to the fund’s Spaces workspace through the tools above. Answer the question from what the tools return, and say plainly when the workspace does not hold the answer.'

const SLOW_DOWN = /^Slow down: .* Try again in (\d+) seconds?\.$/

/** How long a "slow down" refusal asks the caller to wait; null for any other answer. */
export function slowDownWaitMs(result: CallResult): number | null {
  if (!result.isError) return null
  const seconds = SLOW_DOWN.exec(result.text)?.at(1)
  return seconds === undefined ? null : Number(seconds) * 1000
}

/** One tool call as the transcript keeps it. */
export type CallRecord = {
  tool: string
  args: unknown
  isError: boolean
  /** What the model was handed. */
  text: string
  /** Milliseconds spent waiting out the token's per-minute limit first. */
  waitedMs: number
}

export type Transcript = {
  outcome: Outcome
  answer: string
  calls: ReadonlyArray<CallRecord>
}

export type RunOptions = {
  /** How a "slow down" wait is spent; a test passes one that returns at once. */
  sleep?: (ms: number) => Promise<void>
  maxSteps?: number
}

const sleepFor = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * The token's limit is met by waiting it out and calling again, never by
 * handing the model the refusal: the eval scores answers, not the pace of
 * the box it runs on.
 */
async function callPaced(
  client: EvalClient,
  name: string,
  args: unknown,
  sleep: (ms: number) => Promise<void>,
): Promise<{ result: CallResult; waitedMs: number }> {
  let waitedMs = 0
  for (;;) {
    const result = await client.call(name, args)
    const wait = slowDownWaitMs(result)
    if (wait === null) return { result, waitedMs }
    await sleep(wait)
    waitedMs += wait
  }
}

/** The questions a token can try: one whose expected tool is not listed is skipped. */
export function missingTools(
  client: EvalClient,
  question: EvalQuestion,
): ReadonlyArray<string> {
  const listed = new Set(client.tools.map((t) => t.name))
  return question.tools.filter((name) => !listed.has(name))
}

export async function runQuestion(
  client: EvalClient,
  model: LanguageModel,
  question: EvalQuestion,
  n: number,
  options: RunOptions = {},
): Promise<Transcript> {
  const missing = missingTools(client, question)
  if (missing.length > 0)
    return {
      outcome: {
        verdict: 'skip',
        n,
        question: question.question,
        reason: `the server lists no ${missing.join(', ')}`,
      },
      answer: '',
      calls: [],
    }
  const sleep = options.sleep ?? sleepFor
  const calls: Array<CallRecord> = []
  const tools: ToolSet = {}
  for (const listed of client.tools)
    tools[listed.name] = tool({
      description: listed.description ?? listed.title ?? listed.name,
      inputSchema: jsonSchema(listed.inputSchema),
      execute: async (args: unknown) => {
        const { result, waitedMs } = await callPaced(
          client,
          listed.name,
          args,
          sleep,
        )
        calls.push({
          tool: listed.name,
          args,
          isError: result.isError,
          text: result.text,
          waitedMs,
        })
        return result.text
      },
    })
  try {
    const result = await generateText({
      model,
      system: [client.instructions, FRAMING]
        .filter((part) => part !== null)
        .join('\n\n'),
      prompt: question.question,
      tools,
      stopWhen: isStepCount(options.maxSteps ?? EVAL_MAX_STEPS),
    })
    const score = scoreAnswer(question, result.text)
    return {
      outcome: {
        verdict: score.pass ? 'pass' : 'fail',
        n,
        question: question.question,
        tools: calls.map((c) => c.tool),
        chars: calls.reduce((sum, c) => sum + c.text.length, 0),
        score,
      },
      answer: result.text,
      calls,
    }
  } catch (cause) {
    return {
      outcome: {
        verdict: 'error',
        n,
        question: question.question,
        reason: cause instanceof Error ? cause.message : String(cause),
      },
      answer: '',
      calls,
    }
  }
}
