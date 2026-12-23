import { Effect } from 'effect'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, isNull } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { company, entity, standingLine } from '@spaces/db/schema'
import { rememberProgram } from '@spaces/core/writes/standing/memory'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { setAiRouteProgram } from '#/lib/ai/route'
import { createHeldDecisions } from '#/lib/held-decisions'
import { readHeldBeacon } from '#/lib/inbox/held'
import type { HeldDecision } from '#/lib/inbox/held'
import { runHeldDecisionProgram } from '#/lib/inbox/held-commit'
import { askEvents } from './turn'
import { rememberHold, rememberKey } from './remember-hold'
import type { AskEvent } from './types'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * Ask remembering what the reader typed about themselves: the turn holds
 * one memory and writes nothing, the shell's Undo store writes it when the
 * hold runs out, and every guard the server keeps whatever the model does.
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

type Call = { toolName: string; input: unknown }

/**
 * A model that makes these calls in its first step, then answers; the
 * prompt it answered from is kept, tool results included.
 */
function agentModel(calls: ReadonlyArray<Call>) {
  const seen = { prompt: '' }
  const model = new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doStream: async (options) => {
      if (options.prompt.at(-1)?.role === 'tool') {
        seen.prompt = JSON.stringify(options.prompt)
        const chunks = [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'Noted.' },
          { type: 'text-end' as const, id: 't' },
          {
            type: 'finish' as const,
            finishReason: { unified: 'stop' as const, raw: 'stop' },
            usage,
          },
        ]
        return { stream: simulateReadableStream({ chunks }) }
      }
      const chunks = [
        ...calls.map((c, i) => ({
          type: 'tool-call' as const,
          toolCallId: `call-${String(i)}`,
          toolName: c.toolName,
          input: JSON.stringify(c.input),
        })),
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
          usage,
        },
      ]
      return { stream: simulateReadableStream({ chunks }) }
    },
  })
  return { model, seen }
}

const routed = () =>
  Effect.runPromise(
    setAiRouteProgram({
      lane: 'synthesize',
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-opus-5',
    }),
  )

async function turn(question: string, calls: ReadonlyArray<Call>) {
  await routed()
  const { model, seen } = agentModel(calls)
  const events: Array<AskEvent> = []
  for await (const e of askEvents({
    userId: FIXTURE_ACTOR.id,
    threadId: null,
    question,
    scope: [],
    model,
  }))
    events.push(e)
  const end = events.at(-1)
  if (end?.type !== 'end') throw new Error('the turn did not end')
  const remembered = events.flatMap((e) => (e.type === 'remember' ? [e] : []))
  return { events, end: end.turn, remembered, prompt: seen.prompt }
}

const remember = (sentence: string, replaces?: string): Call => ({
  toolName: 'remember',
  input: replaces === undefined ? { sentence } : { sentence, replaces },
})

/** The reader's live memories, by text. */
const liveMine = () =>
  db
    .select({
      id: standingLine.id,
      text: standingLine.text,
      supersedesId: standingLine.supersedesId,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'guidance'),
        eq(standingLine.userId, FIXTURE_ACTOR.id),
        isNull(standingLine.endedAt),
      ),
    )

/** The shell's Undo store, with the toast and the clock faked. */
function shell() {
  const shown: Array<string> = []
  const store = createHeldDecisions({
    now: () => 0,
    show: (_key, label) => void shown.push(label),
    dismiss: () => undefined,
    error: (message) => {
      throw new Error(message)
    },
    beacon: () => true,
  })
  // The beacon route's runner: what the server fn and a closed tab both run.
  const commit = async (decision: HeldDecision) => {
    const out = await Effect.runPromise(
      runHeldDecisionProgram(decision, { id: FIXTURE_ACTOR.id, admin: false }),
    )
    if (!out.ok) throw new Error(out.message)
  }
  const hold = (m: { sentence: string; replaces: string | null }) => {
    const key = rememberKey('answer', m.sentence)
    store.hold(key, rememberHold(m, commit))
    return key
  }
  return { store, shown, hold }
}

async function aCompany(name: string): Promise<string> {
  const [ent] = await db
    .insert(entity)
    .values({ kind: 'company', canonicalName: name })
    .returning({ id: entity.id })
  await db.insert(company).values({ entityId: ent.id })
  return ent.id
}

const PREFERENCE = 'I care most about the founder’s background.'

describe('Ask remembering for the reader', () => {
  it('holds one memory from a preference, writes it after the hold, and the next turn reads it as yours', async () => {
    const asked = await turn(`${PREFERENCE} What about Acme?`, [
      remember(PREFERENCE),
    ])
    expect(asked.remembered).toEqual([
      { type: 'remember', sentence: PREFERENCE, replaces: null },
    ])
    // Not a lookup and not a source: no call strip entry, nothing cited.
    expect(
      asked.events.some((e) => e.type === 'call' && e.call.tool === 'remember'),
    ).toBe(false)
    expect(asked.end.calls).toEqual([])
    expect(asked.end.refs).toEqual([])
    // The turn itself wrote nothing.
    expect(await liveMine()).toEqual([])

    const { store, shown, hold } = shell()
    hold({ sentence: PREFERENCE, replaces: null })
    expect(shown).toEqual(['Remembered for you'])
    await store.flush()
    const mine = await liveMine()
    expect(mine.map((l) => l.text)).toEqual([PREFERENCE])

    const co = await aCompany('Remember Rockets')
    const next = await turn('Tell me about Remember Rockets', [
      { toolName: 'get_context', input: { entity: co } },
    ])
    expect(next.prompt).toContain(`Memory · yours: ${PREFERENCE}`)
    expect(next.remembered).toEqual([])
  })

  it('writes nothing when Undo is pressed inside the hold', async () => {
    const before = await liveMine()
    const said = 'Keep summaries to three bullets.'
    const asked = await turn(said, [remember(said)])
    const m = asked.remembered.at(0)
    if (m === undefined) throw new Error('nothing held')
    const { store, shown, hold } = shell()
    const key = hold(m)
    expect(shown).toEqual(['Remembered for you'])
    expect(store.undo(key)).toBe(true)
    await store.flush()
    expect(await liveMine()).toEqual(before)
  })

  it('refuses a second call in the same turn', async () => {
    const asked = await turn('Show valuations in euros.', [
      remember('Show valuations in euros.'),
      remember('Always show valuations in euros.'),
    ])
    expect(asked.remembered).toHaveLength(1)
    expect(asked.prompt).toContain('One memory per question')
  })

  it('refuses a call in a turn with no typed text', async () => {
    const asked = await turn('   ', [remember(PREFERENCE)])
    expect(asked.remembered).toEqual([])
    expect(asked.prompt).toContain('Only what the reader typed')
  })

  it('holds nothing for a sentence already remembered', async () => {
    const said = 'Flag any down round.'
    await Effect.runPromise(
      rememberProgram(FIXTURE_ACTOR.id, { kind: 'mine' }, said),
    )
    const before = await liveMine()
    const asked = await turn(said, [remember(` ${said.toUpperCase()} `)])
    expect(asked.remembered).toEqual([])
    expect(await liveMine()).toEqual(before)
  })

  it('replaces one of the reader’s own: Undo keeps the old one, the write supersedes it', async () => {
    const old = await Effect.runPromise(
      rememberProgram(
        FIXTURE_ACTOR.id,
        { kind: 'mine' },
        'Write in British English.',
      ),
    )
    const others = (await liveMine()).filter((l) => l.id !== old.line.id)
    const next = 'Write in American English.'
    const asked = await turn(next, [remember(next, `line:${old.line.id}`)])
    const m = asked.remembered.at(0)
    expect(m).toEqual({
      type: 'remember',
      sentence: next,
      replaces: old.line.id,
    })
    if (m === undefined) throw new Error('nothing held')

    const undone = shell()
    undone.store.undo(undone.hold(m))
    expect(undone.shown).toEqual([
      'Remembered for you, in place of an earlier one',
    ])
    expect((await liveMine()).map((l) => l.id)).toContain(old.line.id)

    const kept = shell()
    kept.hold(m)
    await kept.store.flush()
    const mine = (await liveMine()).filter(
      (l) => !others.some((o) => o.id === l.id),
    )
    expect(mine.map((l) => [l.text, l.supersedesId])).toEqual([
      [next, old.line.id],
    ])
  })

  it('never replaces the fund’s memory, and a closed tab’s beacon carries the hold', async () => {
    const fund = await Effect.runPromise(
      rememberProgram(
        FIXTURE_ACTOR.id,
        { kind: 'fund' },
        'Lead with traction.',
      ),
    )
    const asked = await turn('Lead with the team.', [
      remember('Lead with the team.', `line:${fund.line.id}`),
    ])
    expect(asked.remembered).toEqual([])
    expect(asked.prompt).toContain('one of the reader’s own memories')

    // A held decision naming it is refused at the write too.
    const refused = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'remember', sentence: 'x', replaces: fund.line.id },
        { id: FIXTURE_ACTOR.id, admin: false },
      ),
    )
    expect(refused).toEqual({ ok: false, message: 'Not found' })

    expect(
      readHeldBeacon({
        decisions: [{ verb: 'remember', sentence: PREFERENCE, replaces: null }],
      }),
    ).toEqual([{ verb: 'remember', sentence: PREFERENCE, replaces: null }])
  })
})
