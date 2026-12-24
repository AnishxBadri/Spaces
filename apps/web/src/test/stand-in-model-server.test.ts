import { Effect } from 'effect'
import { generateText, jsonSchema, tool } from 'ai'
import type { LanguageModel } from 'ai'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { completeProgram } from '#/lib/ai/complete'
import type { CompleteOptions } from '#/lib/ai/complete'
import { openStreamProgram } from '#/lib/ai/stream'
import type { StreamPart } from '#/lib/ai/stream'
import { setAiRouteProgram } from '#/lib/ai/route'
import { languageModelFor } from '#/lib/ai/providers'
import type { LlmProvider } from '#/lib/ai/providers'
import { embedCallFor } from '#/lib/ai/providers/embed'
import type { EmbeddingProvider } from '#/lib/ai/providers/embed/ids'
import {
  STAND_IN_DEFAULT_TEXT,
  startStandInModelServer,
} from './stand-in-model-server'
import type { StandInServer } from './stand-in-model-server'

/**
 * The stand-in model server, driven through the app's own adapters with the
 * credential's base URL pointed at it: `complete()` for text and objects,
 * `openStream()` for a streamed answer and a tool call, `embedCallFor` for
 * embeddings. Nothing leaves loopback.
 */

let server: StandInServer

beforeAll(async () => {
  server = await startStandInModelServer()
})
afterAll(async () => {
  await server.close()
})
beforeEach(() => {
  server.reset()
})

/** Where each provider's base URL points: the SDKs append their own paths. */
const baseUrl = (provider: LlmProvider): string =>
  provider === 'ollama' ? server.url : `${server.url}/v1`

const model = (provider: LlmProvider, modelId: string): LanguageModel =>
  languageModelFor(
    provider,
    { secret: 'stand-in-key', meta: { baseUrl: baseUrl(provider) } },
    modelId,
  )

const MODELS: Array<[LlmProvider, string]> = [
  ['anthropic', 'claude-opus-5'],
  ['openai', 'gpt-5.5'],
  ['ollama', 'llama3.2'],
]

const opts = (
  provider: LlmProvider,
  modelId: string,
  over: Partial<CompleteOptions> = {},
): CompleteOptions => ({
  caller: { type: 'user', id: FIXTURE_ACTOR.id },
  sensitivity: 'normal',
  budgetChars: 4000,
  instructions: 'You are the deal desk. Answer from the context.',
  subject: 'Which stage is Fernhill Robotics at?',
  model: model(provider, modelId),
  route: { provider, model: modelId },
  maxRetries: 0,
  ...over,
})

const STAGE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    stage: { type: 'string' },
    confidence: { type: 'number' },
  },
  required: ['stage', 'confidence'],
  additionalProperties: false,
}

const pathsSeen = (): Array<string> => server.requests().map((r) => r.path)

describe.each(MODELS)(
  '%s chat through the app adapter',
  (provider, modelId) => {
    it('answers text from a rule matched on the user message', async () => {
      server.setRules([
        {
          match: { user: 'fernhill' },
          reply: { text: 'Fernhill is at Seed.' },
        },
      ])
      const r = await Effect.runPromise(
        completeProgram('synthesize', [], undefined, opts(provider, modelId)),
      )
      expect(r.output).toEqual({ kind: 'text', text: 'Fernhill is at Seed.' })
      expect(r.usage.tokensIn).toBeGreaterThan(0)
      expect(pathsSeen()).toEqual([
        provider === 'ollama'
          ? '/api/chat'
          : provider === 'anthropic'
            ? '/v1/messages'
            : '/v1/chat/completions',
      ])
    })

    it('matches on the system prompt, and falls back to the default text', async () => {
      server.setRules([
        { match: { system: 'nothing like this' }, reply: { text: 'never' } },
        { match: { system: 'deal desk' }, reply: { text: 'From the desk.' } },
      ])
      const ruled = await Effect.runPromise(
        completeProgram('synthesize', [], undefined, opts(provider, modelId)),
      )
      expect(ruled.output).toEqual({ kind: 'text', text: 'From the desk.' })
      server.setRules([])
      const fallback = await Effect.runPromise(
        completeProgram('synthesize', [], undefined, opts(provider, modelId)),
      )
      expect(fallback.output).toEqual({
        kind: 'text',
        text: STAND_IN_DEFAULT_TEXT,
      })
    })

    it('answers an object rule in the shape complete() asks for', async () => {
      server.setRules([
        {
          match: { user: 'stage' },
          reply: { object: { stage: 'Series A', confidence: 0.9 } },
        },
      ])
      const r = await Effect.runPromise(
        completeProgram('extract', [], STAGE_SCHEMA, opts(provider, modelId)),
      )
      expect(r.output).toEqual({
        kind: 'object',
        object: { stage: 'Series A', confidence: 0.9 },
      })
    })

    it('answers an unruled structured request with the smallest object its schema allows', async () => {
      const r = await Effect.runPromise(
        completeProgram('extract', [], STAGE_SCHEMA, opts(provider, modelId)),
      )
      expect(r.output).toEqual({
        kind: 'object',
        object: { stage: 'stand-in', confidence: 0 },
      })
    })

    it('streams an answer and a tool call through openStream(), as Ask does', async () => {
      await Effect.runPromise(
        setAiRouteProgram({
          lane: 'synthesize',
          sensitivity: 'normal',
          provider,
          model: modelId,
        }),
      )
      server.setRules([
        {
          match: { user: 'look up' },
          reply: {
            tool: {
              name: 'lookup_company',
              input: { name: 'Fernhill Robotics' },
            },
            then: 'Fernhill Robotics is a seed-stage robotics company.',
          },
        },
        { match: {}, reply: { text: 'A streamed answer in several words.' } },
      ])
      const executed: Array<unknown> = []
      const streamed = async (subject: string) => {
        const opened = await Effect.runPromise(
          openStreamProgram('synthesize', [], {
            caller: { type: 'user', id: FIXTURE_ACTOR.id },
            sensitivity: 'normal',
            budgetChars: 4000,
            instructions: 'Answer the question.',
            subject,
            model: model(provider, modelId),
            tools: {
              lookup_company: tool({
                description: 'Find a company by name.',
                inputSchema: jsonSchema<{ name: string }>({
                  type: 'object',
                  properties: { name: { type: 'string' } },
                  required: ['name'],
                }),
                execute: async (input) => {
                  executed.push(input)
                  return { found: true }
                },
              }),
            },
            maxSteps: 3,
          }),
        )
        const parts: Array<StreamPart> = []
        for await (const part of opened.parts) parts.push(part)
        return parts
      }

      const plain = await streamed('Tell me about the pipeline.')
      const texts = plain.flatMap((p) => (p.type === 'text' ? [p.text] : []))
      expect(texts.length).toBeGreaterThan(1)
      expect(texts.join('')).toBe('A streamed answer in several words.')

      const withTool = await streamed('Please look up Fernhill.')
      expect(withTool.filter((p) => p.type !== 'text')).toEqual([
        expect.objectContaining({
          type: 'tool-call',
          toolName: 'lookup_company',
        }),
        expect.objectContaining({
          type: 'tool-result',
          toolName: 'lookup_company',
        }),
      ])
      expect(executed).toEqual([{ name: 'Fernhill Robotics' }])
      expect(
        withTool.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''),
      ).toBe('Fernhill Robotics is a seed-stage robotics company.')
      // One plain stream, then the tool call and the answer after its result,
      // each a streamed request.
      expect(server.requests().map((r) => r.body)).toEqual([
        expect.objectContaining({ stream: true }),
        expect.objectContaining({ stream: true }),
        expect.objectContaining({ stream: true }),
      ])
    })

    it('answers the same request identically twice', async () => {
      server.setRules([{ match: {}, reply: { text: 'Same every time.' } }])
      const once = await generateText({
        model: model(provider, modelId),
        prompt: 'Hello',
        maxRetries: 0,
      })
      const twice = await generateText({
        model: model(provider, modelId),
        prompt: 'Hello',
        maxRetries: 0,
      })
      expect(twice.text).toBe(once.text)
      // Ollama's wire format carries no id, so the SDK mints its own.
      if (provider !== 'ollama')
        expect(twice.response.id).toBe(once.response.id)
      // The wire itself: the recorded request replayed answers byte for byte.
      const sent = server.requests().at(0)
      if (sent === undefined) throw new Error('a recorded request expected')
      const replay = async (): Promise<string> => {
        const res = await fetch(`${server.url}${sent.path}`, {
          method: 'POST',
          body: JSON.stringify(sent.body),
        })
        return res.text()
      }
      const raw = await replay()
      expect(raw.length).toBeGreaterThan(0)
      expect(await replay()).toBe(raw)
      expect(twice.usage).toEqual(once.usage)
    })
  },
)

describe('Anthropic structured output', () => {
  it('reads output_config.format on a model with native structured output', async () => {
    await Effect.runPromise(
      completeProgram(
        'extract',
        [],
        STAGE_SCHEMA,
        opts('anthropic', 'claude-opus-5'),
      ),
    )
    const body = server.requests().at(0)?.body
    expect(body).toMatchObject({
      output_config: { format: { type: 'json_schema' } },
    })
  })

  it('answers the forced json tool on a model without it', async () => {
    server.setRules([
      { match: {}, reply: { object: { stage: 'Seed', confidence: 0.5 } } },
    ])
    const r = await Effect.runPromise(
      completeProgram(
        'extract',
        [],
        STAGE_SCHEMA,
        opts('anthropic', 'claude-3-haiku-20240307'),
      ),
    )
    expect(server.requests().at(0)?.body).toMatchObject({
      tools: [expect.objectContaining({ name: 'json' })],
    })
    expect(r.output).toEqual({
      kind: 'object',
      object: { stage: 'Seed', confidence: 0.5 },
    })
  })
})

describe.each<[EmbeddingProvider, string, number]>([
  ['openai', 'text-embedding-3-small', 768],
  ['ollama', 'nomic-embed-text', 768],
  ['openai', 'text-embedding-3-small', 256],
])('%s embeddings (%s, %d wide)', (provider, modelId, dims) => {
  const embed = (texts: Array<string>) =>
    Effect.runPromise(
      embedCallFor(
        provider,
        {
          secret: 'stand-in-key',
          meta: {
            baseUrl: provider === 'ollama' ? server.url : `${server.url}/v1`,
          },
        },
        modelId,
        dims,
        undefined,
        0,
      )(texts),
    )

  const cosine = (a: Array<number>, b: Array<number>): number =>
    a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0)

  it('places texts that share words nearer than unrelated ones', async () => {
    const r = await embed([
      'Fernhill Robotics raised a seed round for warehouse robots',
      'Fernhill Robotics seed round for warehouse robotics',
      'Quarterly olive harvest in the valley vineyards',
    ])
    const [a, b, c] = [0, 1, 2].map((i) => r.embeddings.at(i))
    if (a === undefined || b === undefined || c === undefined)
      throw new Error('three vectors expected')
    expect(a).toHaveLength(dims)
    expect(cosine(a, a)).toBeCloseTo(1, 6)
    expect(cosine(a, b)).toBeGreaterThan(0.5)
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c))
    expect(Math.abs(cosine(a, c))).toBeLessThan(0.3)
  })

  it('answers the same texts with the same vectors', async () => {
    const once = await embed(['Lumen Health pre-seed'])
    const twice = await embed(['Lumen Health pre-seed'])
    expect(twice.embeddings).toEqual(once.embeddings)
  })
})

describe('control routes', () => {
  const call = async (path: string, init?: RequestInit): Promise<unknown> => {
    const res = await fetch(`${server.url}${path}`, init)
    const body: unknown = await res.json()
    return body
  }

  it('replaces the rules, records requests with keys redacted, and resets both', async () => {
    expect(
      await call('/__rules', {
        method: 'POST',
        body: JSON.stringify([
          { match: { user: 'ping' }, reply: { text: 'pong' } },
        ]),
      }),
    ).toEqual({ rules: 1 })
    const r = await generateText({
      model: model('openai', 'gpt-5.5'),
      prompt: 'ping',
      maxRetries: 0,
    })
    expect(r.text).toBe('pong')

    const recorded = await call('/__requests')
    expect(recorded).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/v1/chat/completions',
        headers: expect.objectContaining({ authorization: '[redacted]' }),
        body: expect.objectContaining({ model: 'gpt-5.5' }),
      }),
    ])

    expect(await call('/__reset', { method: 'POST' })).toEqual({ reset: true })
    expect(await call('/__requests')).toEqual([])
    const after = await generateText({
      model: model('openai', 'gpt-5.5'),
      prompt: 'ping',
      maxRetries: 0,
    })
    expect(after.text).toBe(STAND_IN_DEFAULT_TEXT)
  })

  it('refuses a malformed rule list', async () => {
    const res = await fetch(`${server.url}/__rules`, {
      method: 'POST',
      body: JSON.stringify([{ match: {}, reply: { nonsense: true } }]),
    })
    expect(res.status).toBe(400)
  })

  it('lists models on the Ollama tags route', async () => {
    expect(await call('/api/tags')).toMatchObject({
      models: [
        expect.objectContaining({ name: 'llama3.2:latest' }),
        expect.objectContaining({ name: 'nomic-embed-text:latest' }),
      ],
    })
  })
})
