import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { count, desc, lte, ne } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { aiRoute, aiUsage, workspace } from '@spaces/db/schema'
import type { AiCapsSetting } from '@spaces/db/schema/workspace'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { storeCredential } from '@spaces/core/writes/vault'
import type { ContextItem } from '@spaces/core/context/types'
import { completeMessage, completeProgram } from './complete'
import type { CompleteOptions } from './complete'
import { setAiRouteProgram } from './route'
import { runTestCall } from './providers/test-call'
import { testAiProviderProgram } from './providers/settings'
import { setAiCapsProgram, usageTodayProgram } from './caps'

/**
 * `complete()` through an injected `MockLanguageModelV4`: route, sensitivity
 * refusal, prompt and `ai_usage` row are real, and nothing reaches a network.
 * The Test call exercising the real Anthropic adapter gets a stub `fetch`.
 */

const ITEMS: ContextItem[] = [
  {
    ref: 'attr:e1:stage',
    kind: 'attribute',
    text: 'Stage: Seed',
    entityIds: ['e1'],
    at: null,
  },
  {
    ref: 'note:n1',
    kind: 'note',
    text: 'Raising a Series A in Q4.',
    entityIds: ['e1'],
    at: '2026-09-01',
  },
]

const USER = { type: 'user', id: FIXTURE_ACTOR.id } as const

const opts = (over: Partial<CompleteOptions> = {}): CompleteOptions => ({
  caller: USER,
  sensitivity: 'normal',
  budgetChars: 4000,
  instructions: 'Answer from the context, citing it.',
  subject: 'Which stage is this company at?',
  ...over,
})

/** A model that answers `text` with the given token counts, recording calls. */
function mockModel(
  text = 'Series A',
  tokensIn = 12,
  tokensOut = 3,
  cacheRead: number | undefined = undefined,
) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: tokensIn,
          noCache: tokensIn - (cacheRead ?? 0),
          cacheRead,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: tokensOut,
          text: tokensOut,
          reasoning: undefined,
        },
      },
      warnings: [],
    }),
  })
}

async function usageRows() {
  const [{ value }] = await db.select({ value: count() }).from(aiUsage)
  return value
}

const lastUsage = async () =>
  (await db.select().from(aiUsage).orderBy(desc(aiUsage.at)).limit(1)).at(0)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('complete()', () => {
  it('fails LaneNotRouted with no route configured, before any model is called', async () => {
    const model = mockModel()
    const failure = await Effect.runPromise(
      Effect.flip(
        completeProgram('classify', ITEMS, undefined, opts({ model })),
      ),
    )
    expect(failure._tag).toBe('LaneNotRouted')
    expect(completeMessage(failure)).toBe(
      'No model is routed for the classify lane',
    )
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await usageRows()).toBe(0)
  })

  it('refuses a sensitive call routed to a cloud provider, and runs it routed to Ollama', async () => {
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'classify',
        sensitivity: 'sensitive',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
    const cloud = mockModel()
    const refused = await Effect.runPromise(
      Effect.flip(
        completeProgram(
          'classify',
          ITEMS,
          undefined,
          opts({ sensitivity: 'sensitive', model: cloud }),
        ),
      ),
    )
    expect(refused._tag).toBe('SensitiveRouteRefused')
    expect(cloud.doGenerateCalls).toHaveLength(0)
    expect(await usageRows()).toBe(0)

    // The same cell, re-pointed at the local provider: the same call runs.
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'classify',
        sensitivity: 'sensitive',
        provider: 'ollama',
        model: 'llama3.2',
      }),
    )
    expect(await db.select().from(aiRoute)).toHaveLength(1)
    const local = mockModel()
    const result = await Effect.runPromise(
      completeProgram(
        'classify',
        ITEMS,
        undefined,
        opts({ sensitivity: 'sensitive', model: local }),
      ),
    )
    expect(result.output).toEqual({ kind: 'text', text: 'Series A' })
    expect(result.target).toEqual({ provider: 'ollama', model: 'llama3.2' })
    expect(local.doGenerateCalls).toHaveLength(1)
    expect(await lastUsage()).toMatchObject({
      lane: 'classify',
      provider: 'ollama',
      model: 'llama3.2',
    })
  })

  it('renders the items as [ref] text, and writes one ai_usage row with both token counts and the caller', async () => {
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'synthesize',
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-opus-5',
      }),
    )
    const model = mockModel('A seed-stage company raising its A.', 40, 9)
    const before = await usageRows()

    await Effect.runPromise(
      completeProgram('synthesize', ITEMS, undefined, opts({ model })),
    )

    const [call] = model.doGenerateCalls
    expect(JSON.stringify(call.prompt)).toContain(
      '[attr:e1:stage] Stage: Seed\\n\\n[note:n1] Raising a Series A in Q4.',
    )
    expect(await usageRows()).toBe(before + 1)
    expect(await lastUsage()).toMatchObject({
      lane: 'synthesize',
      provider: 'anthropic',
      model: 'claude-opus-5',
      tokensIn: 40,
      tokensOut: 9,
      callerType: 'user',
      callerId: FIXTURE_ACTOR.id,
      jobRunId: null,
    })
  })

  it('returns an object when handed an output schema', async () => {
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'extract',
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
    const model = mockModel(
      '{"stage":{"value":"seed","refs":["attr:e1:stage"]}}',
    )
    const result = await Effect.runPromise(
      completeProgram(
        'extract',
        ITEMS,
        {
          type: 'object',
          properties: {
            stage: {
              type: 'object',
              properties: {
                value: { type: 'string' },
                refs: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
        opts({ model }),
      ),
    )
    expect(result.output).toEqual({
      kind: 'object',
      object: { stage: { value: 'seed', refs: ['attr:e1:stage'] } },
    })
  })

  it('wraps a provider failure as ProviderCallFailed and records no usage', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434')
      },
    })
    const before = await usageRows()
    const failure = await Effect.runPromise(
      Effect.flip(
        completeProgram(
          'extract',
          ITEMS,
          undefined,
          opts({
            model,
            maxRetries: 0,
            route: { provider: 'anthropic', model: 'claude-haiku-4-5' },
          }),
        ),
      ),
    )
    expect(failure._tag).toBe('ProviderCallFailed')
    expect(completeMessage(failure)).toBe('Anthropic did not answer')
    expect(await usageRows()).toBe(before)
  })
})

describe('the Providers Test call through complete()', () => {
  it('runs the injected model and writes one ai_usage row for the user who pressed it', async () => {
    const model = mockModel('OK', 9, 1)
    const before = await usageRows()
    const result = await Effect.runPromise(
      runTestCall(model, {
        provider: 'anthropic',
        lane: 'classify',
        caller: USER,
      }),
    )
    expect(result).toEqual({ ok: true, text: 'OK' })
    expect(await usageRows()).toBe(before + 1)
    expect(await lastUsage()).toMatchObject({
      provider: 'anthropic',
      model: 'mock-model',
      tokensIn: 9,
      tokensOut: 1,
      callerType: 'user',
      callerId: FIXTURE_ACTOR.id,
    })
  })

  it('the demo: classify routed to Anthropic, Test pressed, one row with the routed model and real counts', async () => {
    // The demo's grid: classify → Anthropic and nothing else. The earlier
    // tests in this file routed other lanes to Anthropic, and the Test call
    // records under the first lane routed to its provider.
    await db.delete(aiRoute).where(ne(aiRoute.lane, 'classify'))
    await Effect.runPromise(
      setAiRouteProgram({
        lane: 'classify',
        sensitivity: 'normal',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
      }),
    )
    await storeCredential({
      scope: 'workspace',
      provider: 'anthropic',
      kind: 'llm',
      secret: 'sk-ant-test-demo-0000',
      meta: {},
      createdBy: FIXTURE_ACTOR.id,
    })
    const sent: unknown[] = []
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      sent.push(typeof init?.body === 'string' ? JSON.parse(init.body) : null)
      return new Response(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 14, output_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const before = await usageRows()

    const result = await Effect.runPromise(
      testAiProviderProgram('anthropic', FIXTURE_ACTOR.id),
    )

    expect(result).toEqual({ ok: true, text: 'OK' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ model: 'claude-haiku-4-5' })
    expect(await usageRows()).toBe(before + 1)
    expect(await lastUsage()).toMatchObject({
      lane: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      tokensIn: 14,
      tokensOut: 2,
      callerType: 'user',
      callerId: FIXTURE_ACTOR.id,
    })
  })

  it("keeps the provider's own words on a refusal, and records no usage", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('invalid x-api-key')
      },
    })
    const before = await usageRows()
    const result = await Effect.runPromise(
      runTestCall(model, {
        provider: 'anthropic',
        lane: 'classify',
        caller: USER,
      }),
    )
    expect(result).toEqual({
      ok: false,
      status: null,
      message: 'invalid x-api-key',
    })
    expect(await usageRows()).toBe(before)
  })
})

/** Sets `workspace.settings.ai_caps`, creating the singleton if absent. */
async function capAt(aiCaps: AiCapsSetting | null) {
  const settings = aiCaps === null ? {} : { ai_caps: aiCaps }
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings })
    .onConflictDoUpdate({ target: workspace.id, set: { settings } })
}

/** Every usage row the earlier tests in this file wrote, so a day starts at 0. */
const clearUsage = () => db.delete(aiUsage).where(lte(aiUsage.at, new Date()))

const ROUTE = { provider: 'anthropic', model: 'claude-haiku-4-5' } as const

describe('the AI cap (SPA-73)', () => {
  it('refuses with CapExceeded before any model call once the day is at the ceiling, naming it and the reset', async () => {
    await clearUsage()
    await capAt({ daily_tokens: 20 })
    await db.insert(aiUsage).values({
      lane: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      tokensIn: 15,
      tokensOut: 5,
      callerType: 'system',
    })
    const model = mockModel()
    const failure = await Effect.runPromise(
      Effect.flip(
        completeProgram(
          'extract',
          ITEMS,
          undefined,
          opts({ model, route: ROUTE }),
        ),
      ),
    )
    expect(failure._tag).toBe('CapExceeded')
    if (failure._tag !== 'CapExceeded') throw new Error('unreachable')
    expect(failure.ceiling).toBe(20)
    expect(failure.used).toBe(20)
    expect(failure.resetsAt).toMatch(/T00:00:00\.000Z$/)
    expect(completeMessage(failure)).toBe(
      "Today's AI cap of 20 tokens is reached; resets at 00:00 UTC",
    )
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(await usageRows()).toBe(1)
  })

  it('the demo: a low daily cap, Test pressed twice — the first runs and is recorded past the ceiling, the second refuses', async () => {
    await clearUsage()
    await capAt(null)
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: 10, perRunTokens: null }),
    )
    const via = {
      provider: 'anthropic',
      lane: 'classify',
      caller: USER,
    } as const

    // Under the ceiling when it starts, so it runs to completion and its
    // 15 tokens are recorded even though they carry the day past 10.
    const first = mockModel('OK', 12, 3)
    expect(await Effect.runPromise(runTestCall(first, via))).toEqual({
      ok: true,
      text: 'OK',
    })
    expect(first.doGenerateCalls).toHaveLength(1)
    const today = await Effect.runPromise(usageTodayProgram(new Date()))
    expect((today.tokensIn ?? 0) + (today.tokensOut ?? 0)).toBe(15)

    const second = mockModel('OK', 12, 3)
    expect(await Effect.runPromise(runTestCall(second, via))).toEqual({
      ok: false,
      status: null,
      message: "Today's AI cap of 10 tokens is reached; resets at 00:00 UTC",
    })
    expect(second.doGenerateCalls).toHaveLength(0)
    expect(await usageRows()).toBe(1)
  })

  it("does not count yesterday's usage against today's cap", async () => {
    await clearUsage()
    await capAt({ daily_tokens: 20 })
    await db.insert(aiUsage).values({
      lane: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      tokensIn: 500,
      tokensOut: 500,
      callerType: 'system',
      at: new Date(Date.now() - 36 * 60 * 60 * 1000),
    })
    const model = mockModel()
    await Effect.runPromise(
      completeProgram(
        'extract',
        ITEMS,
        undefined,
        opts({ model, route: ROUTE }),
      ),
    )
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  it('refuses a call whose budget estimate is over the per-run cap', async () => {
    await capAt({ per_run_tokens: 100 })
    const model = mockModel()
    const failure = await Effect.runPromise(
      Effect.flip(
        completeProgram(
          'extract',
          ITEMS,
          undefined,
          opts({ model, route: ROUTE, budgetChars: 4000 }),
        ),
      ),
    )
    expect(completeMessage(failure)).toBe(
      "This call's estimated 1,000 tokens is over the per-run AI cap of 100",
    )
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('never refuses with no cap configured', async () => {
    await capAt({ daily_tokens: 5 })
    await Effect.runPromise(
      setAiCapsProgram({ dailyTokens: null, perRunTokens: null }),
    )
    const [ws] = await db.select().from(workspace)
    expect(ws.settings).not.toHaveProperty('ai_caps')
    await db.insert(aiUsage).values({
      lane: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
      callerType: 'system',
    })
    const model = mockModel()
    const result = await Effect.runPromise(
      completeProgram(
        'extract',
        ITEMS,
        undefined,
        opts({ model, route: ROUTE }),
      ),
    )
    expect(result.output).toEqual({ kind: 'text', text: 'Series A' })
    expect(model.doGenerateCalls).toHaveLength(1)
  })
})

describe('the request complete() sends', () => {
  const MARK = { anthropic: { cacheControl: { type: 'ephemeral' } } }

  it('sends the instructions as a cached system part and the context then the subject as the user part, on Anthropic', async () => {
    const model = mockModel('Series A', 40, 9, 32)
    const result = await Effect.runPromise(
      completeProgram(
        'extract',
        ITEMS,
        undefined,
        opts({ model, route: ROUTE }),
      ),
    )
    const [call] = model.doGenerateCalls
    expect(call.prompt).toEqual([
      {
        role: 'system',
        content: 'Answer from the context, citing it.',
        providerOptions: MARK,
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[attr:e1:stage] Stage: Seed\n\n[note:n1] Raising a Series A in Q4.\n\nWhich stage is this company at?',
          },
        ],
      },
    ])
    expect(result.usage).toEqual({
      tokensIn: 40,
      tokensOut: 9,
      tokensCached: 32,
    })
    // The ledger keeps the cache reads beside the counts they are part of.
    expect(await lastUsage()).toMatchObject({
      tokensIn: 40,
      tokensOut: 9,
      tokensCached: 32,
    })
  })

  it('sends the same shape with no marker to a provider that reads none, and reports no cached count', async () => {
    const model = mockModel()
    const result = await Effect.runPromise(
      completeProgram(
        'extract',
        ITEMS,
        undefined,
        opts({ model, route: { provider: 'ollama', model: 'llama3.1' } }),
      ),
    )
    const [call] = model.doGenerateCalls
    expect(call.prompt[0]).toEqual({
      role: 'system',
      content: 'Answer from the context, citing it.',
    })
    expect(call.prompt.at(1)?.role).toBe('user')
    expect(JSON.stringify(call.prompt)).not.toContain('cacheControl')
    expect(result.usage.tokensCached).toBeNull()
    expect((await lastUsage())?.tokensCached).toBeNull()
  })

  it('keeps the vision files after the text of the user part', async () => {
    const model = mockModel()
    const data = new Uint8Array([37, 80, 68, 70])
    await Effect.runPromise(
      completeProgram(
        'vision',
        [],
        undefined,
        opts({
          model,
          route: ROUTE,
          instructions: 'Transcribe the attached pages.',
          subject: 'Pages 1–2 of "deck.pdf".',
          files: [{ mediaType: 'application/pdf', data, name: 'deck.pdf' }],
        }),
      ),
    )
    const [call] = model.doGenerateCalls
    expect(call.prompt[0]).toMatchObject({
      role: 'system',
      content: 'Transcribe the attached pages.',
    })
    const user = call.prompt.at(1)
    if (user?.role !== 'user') throw new Error('no user part')
    expect(user.content.map((p) => p.type)).toEqual(['text', 'file'])
    expect(user.content[0]).toMatchObject({
      type: 'text',
      text: 'Pages 1–2 of "deck.pdf".',
    })
    expect(user.content[1]).toMatchObject({
      type: 'file',
      mediaType: 'application/pdf',
      filename: 'deck.pdf',
    })
  })
})
