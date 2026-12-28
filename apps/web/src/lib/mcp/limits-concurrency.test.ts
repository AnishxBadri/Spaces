import { Effect, Schema } from 'effect'
import { eq } from 'drizzle-orm'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { workspace } from '@spaces/db/schema'
import { task } from '@spaces/db/schema/tasks'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { createApiTokenProgram } from '#/lib/tokens/store'
import type { CreatedApiToken } from '#/lib/tokens/store'
import { handleMcpRequest } from './server'
import { slowDownSentence, writesUsedSentence } from './call-log'
import type * as CallLog from './call-log'
import type * as TokenLock from './token-lock'

/**
 * The per-token limits under overlapping calls: a JSON-RPC batch in one
 * POST, and many POSTs at once, through `handleMcpRequest` with a real
 * token. Every call in a test lands inside one minute and one day, so the
 * counts are the same whenever in the minute it runs.
 */

/**
 * While armed, each call's log row is held back until the next call's limit
 * read has finished, or until nothing else could run first: the one parked
 * call holds the token's lock and every other unfinished call waits on it,
 * or every unfinished call is parked and none holds or waits. A row written
 * inside the lock always ends on that second rule, so the answers do not
 * depend on the gate; a row written outside it always loses to the next
 * call's count. Ordering only, by counting calls, never by time.
 */
const gate = vi.hoisted(() => {
  type Parked = { readsSeen: number; release: () => void }
  type State = {
    armed: boolean
    calls: number
    on: 'call' | 'write'
    waiting: number
    inside: number
    recorded: number
    reads: number
    parked: Array<Parked>
  }
  const state: State = {
    armed: false,
    calls: 0,
    on: 'call',
    waiting: 0,
    inside: 0,
    recorded: 0,
    reads: 0,
    parked: [],
  }
  const evaluate = () => {
    const unfinished = state.calls - state.recorded
    const read = state.parked.filter((p) => state.reads > p.readsSeen)
    const lockHolderAlone =
      state.parked.length === 1 &&
      state.inside === 1 &&
      state.waiting === unfinished - 1
    const allParked =
      state.parked.length > 0 &&
      state.inside === 0 &&
      state.waiting === 0 &&
      state.parked.length === unfinished
    const out =
      read.length > 0
        ? read
        : lockHolderAlone || allParked
          ? state.parked.slice(0, 1)
          : []
    for (const p of out) {
      state.parked.splice(state.parked.indexOf(p), 1)
      p.release()
    }
  }
  return {
    state,
    evaluate,
    park: () =>
      new Promise<void>((release) => {
        state.parked.push({ readsSeen: state.reads, release })
        evaluate()
      }),
    read: (kind: 'call' | 'write') => {
      if (!state.armed || kind !== state.on) return
      state.reads += 1
      evaluate()
    },
    arm: (calls: number, on: 'call' | 'write') => {
      Object.assign(state, {
        armed: true,
        calls,
        on,
        waiting: 0,
        inside: 0,
        recorded: 0,
        reads: 0,
        parked: [],
      })
    },
    disarm: () => {
      state.armed = false
    },
  }
})

vi.mock('./call-log', async (importOriginal) => {
  const real = await importOriginal<typeof CallLog>()
  const { Effect: E } = await import('effect')
  return {
    ...real,
    recordMcpCallProgram: (entry: CallLog.McpCallEntry) =>
      gate.state.armed
        ? E.promise(gate.park).pipe(
            E.andThen(real.recordMcpCallProgram(entry)),
            E.ensuring(
              E.sync(() => {
                gate.state.recorded += 1
                gate.evaluate()
              }),
            ),
          )
        : real.recordMcpCallProgram(entry),
    callLimitRefusalProgram: (
      ...args: Parameters<typeof real.callLimitRefusalProgram>
    ) =>
      real
        .callLimitRefusalProgram(...args)
        .pipe(E.tap(() => E.sync(() => gate.read('call')))),
    writeLimitRefusalProgram: (
      ...args: Parameters<typeof real.writeLimitRefusalProgram>
    ) =>
      real
        .writeLimitRefusalProgram(...args)
        .pipe(E.tap(() => E.sync(() => gate.read('write')))),
  }
})

/** The real lock, counting who waits on it and who holds it. */
vi.mock('./token-lock', async (importOriginal) => {
  const real = await importOriginal<typeof TokenLock>()
  const { Effect: E } = await import('effect')
  const counted = (delta: Partial<{ waiting: number; inside: number }>) =>
    E.sync(() => {
      gate.state.waiting += delta.waiting ?? 0
      gate.state.inside += delta.inside ?? 0
      gate.evaluate()
    })
  return {
    ...real,
    makeKeyedLock: () => {
      const lock = real.makeKeyedLock()
      return {
        ...lock,
        withKey:
          (key: string) =>
          <TValue, TError, TNeeds>(
            self: Effect.Effect<TValue, TError, TNeeds>,
          ): Effect.Effect<TValue, TError, TNeeds> =>
            counted({ waiting: 1 }).pipe(
              E.andThen(
                lock.withKey(key)(
                  counted({ waiting: -1, inside: 1 }).pipe(
                    E.andThen(self),
                    E.ensuring(counted({ inside: -1 })),
                  ),
                ),
              ),
            ),
      }
    },
  }
})

/** Run `body` with every log row of its `calls` calls held back by the gate. */
async function gated<T>(
  calls: number,
  on: 'call' | 'write',
  body: () => Promise<T>,
): Promise<T> {
  gate.arm(calls, on)
  try {
    return await body()
  } finally {
    gate.disarm()
  }
}

const ENDPOINT = 'http://localhost/api/mcp'

const mint = (name: string) =>
  Effect.runPromise(createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name }))

/** The workspace's limits, as the row the admin's setting writes. */
const setLimits = (callsPerMinute: number, writesPerDay: number) =>
  db
    .insert(workspace)
    .values({
      id: 1,
      name: 'Fund',
      mcpCallsPerMinute: callsPerMinute,
      mcpWritesPerDay: writesPerDay,
    })
    .onConflictDoUpdate({
      target: workspace.id,
      set: { mcpCallsPerMinute: callsPerMinute, mcpWritesPerDay: writesPerDay },
    })

afterEach(async () => {
  await setLimits(120, 50)
})

type Call = { name: string; arguments: unknown }

const createTask = (i: number): Call => ({
  name: 'create_task',
  arguments: { text: `Chase the Halvorsen term sheet ${String(i)}` },
})
const listRegistry: Call = { name: 'list_registry', arguments: {} }

const message = (call: Call, id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: call,
})

const post = (token: CreatedApiToken, body: unknown) =>
  handleMcpRequest(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      },
      body: JSON.stringify(body),
    }),
  )

const Reply = Schema.Struct({
  id: Schema.Number,
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
    isError: Schema.optional(Schema.Boolean),
  }),
})
type Reply = typeof Reply.Type

/** What one call was answered: the text, and whether it was an error. */
type Heard = { text: string; isError: boolean }

const heard = (reply: Reply): Heard => ({
  text: reply.result.content.at(0)?.text ?? '',
  isError: reply.result.isError ?? false,
})

/** Every call in one POST, as a JSON-RPC batch; replies in call order. */
async function batch(
  token: CreatedApiToken,
  calls: ReadonlyArray<Call>,
): Promise<Array<Heard>> {
  const response = await post(
    token,
    calls.map((c, i) => message(c, i + 1)),
  )
  expect(response.status).toBe(200)
  const replies = Schema.decodeUnknownSync(Schema.Array(Reply))(
    await response.json(),
  )
  return [...replies].sort((a, b) => a.id - b.id).map(heard)
}

/** Every call in its own POST, all at once. */
const parallel = (token: CreatedApiToken, calls: ReadonlyArray<Call>) =>
  Promise.all(
    calls.map(async (c) => {
      const response = await post(token, message(c, 1))
      expect(response.status).toBe(200)
      return heard(Schema.decodeUnknownSync(Reply)(await response.json()))
    }),
  )

const tasksBy = async (token: CreatedApiToken) =>
  (
    await db
      .select({ id: task.id })
      .from(task)
      .where(eq(task.viaTokenId, token.id))
  ).length

const tally = (answers: ReadonlyArray<Heard>, refusal: string) => ({
  answered: answers.filter((a) => !a.isError).length,
  refused: answers.filter((a) => a.isError && a.text === refusal).length,
  other: answers.filter((a) => a.isError && a.text !== refusal).length,
})

const tasks = (n: number) => Array.from({ length: n }, (_, i) => createTask(i))
const reads = (n: number) => Array.from({ length: n }, () => listRegistry)

/** The slow-down refusal for `perMinute`, whatever the wait it names. */
const slowedDown = (answers: ReadonlyArray<Heard>, perMinute: number) => {
  const head = slowDownSentence(perMinute, 30_000).split(' Try again')[0] ?? ''
  return answers.map((a) =>
    a.isError && a.text.startsWith(head) ? { ...a, text: head } : a,
  )
}

describe('the write limit under overlapping calls', () => {
  it('one batch of 10 create_task with 3 writes a day writes exactly 3', async () => {
    await setLimits(120, 3)
    const token = await mint('Halvorsen batch')
    const answers = await batch(token, tasks(10))
    expect(tally(answers, writesUsedSentence(3))).toEqual({
      answered: 3,
      refused: 7,
      other: 0,
    })
    expect(await tasksBy(token)).toBe(3)
  })

  it('10 create_task POSTs at once with 3 writes a day write exactly 3', async () => {
    await setLimits(120, 3)
    const token = await mint('Halvorsen parallel')
    const answers = await parallel(token, tasks(10))
    expect(tally(answers, writesUsedSentence(3))).toEqual({
      answered: 3,
      refused: 7,
      other: 0,
    })
    expect(await tasksBy(token)).toBe(3)
  })
})

describe('the call limit under overlapping calls', () => {
  it('20 reads in parallel POSTs at 5 a minute answer exactly 5', async () => {
    await setLimits(5, 50)
    const token = await mint('Brannstrom parallel')
    const answers = slowedDown(await parallel(token, reads(20)), 5)
    expect(
      tally(answers, slowDownSentence(5, 30_000).split(' Try again')[0] ?? ''),
    ).toEqual({
      answered: 5,
      refused: 15,
      other: 0,
    })
  })

  it('one batch of 20 reads at 5 a minute answers exactly 5', async () => {
    await setLimits(5, 50)
    const token = await mint('Brannstrom batch')
    const answers = slowedDown(await batch(token, reads(20)), 5)
    expect(
      tally(answers, slowDownSentence(5, 30_000).split(' Try again')[0] ?? ''),
    ).toEqual({
      answered: 5,
      refused: 15,
      other: 0,
    })
  })
})

describe('with each log row held back until the next call has counted', () => {
  const head = (perMinute: number) =>
    slowDownSentence(perMinute, 30_000).split(' Try again')[0] ?? ''

  it.each(['batch', 'parallel'] as const)(
    'writes by %s: 10 create_task at 3 a day write exactly 3',
    async (how) => {
      await setLimits(120, 3)
      const token = await mint(`Lindqvist gated writes ${how}`)
      const run = how === 'batch' ? batch : parallel
      const answers = await gated(10, 'write', () => run(token, tasks(10)))
      expect(tally(answers, writesUsedSentence(3))).toEqual({
        answered: 3,
        refused: 7,
        other: 0,
      })
      expect(await tasksBy(token)).toBe(3)
    },
  )

  it.each(['batch', 'parallel'] as const)(
    'reads by %s: 20 list_registry at 5 a minute answer exactly 5',
    async (how) => {
      await setLimits(5, 50)
      const token = await mint(`Lindqvist gated reads ${how}`)
      const run = how === 'batch' ? batch : parallel
      const answers = slowedDown(
        await gated(20, 'call', () => run(token, reads(20))),
        5,
      )
      expect(tally(answers, head(5))).toEqual({
        answered: 5,
        refused: 15,
        other: 0,
      })
    },
  )
})

describe('tokens are held apart', () => {
  it('two tokens at once each get their own full allowance', async () => {
    await setLimits(120, 3)
    const [first, second] = await Promise.all([
      mint('Okonkwo one'),
      mint('Okonkwo two'),
    ])
    const [a, b] = await Promise.all([
      batch(first, tasks(10)),
      parallel(second, tasks(10)),
    ])
    for (const answers of [a, b])
      expect(tally(answers, writesUsedSentence(3))).toEqual({
        answered: 3,
        refused: 7,
        other: 0,
      })
    expect(await tasksBy(first)).toBe(3)
    expect(await tasksBy(second)).toBe(3)
  })
})

describe('a refused call releases the next', () => {
  it('unknown tools and bad inputs between writes leave the queue moving', async () => {
    await setLimits(120, 3)
    const token = await mint('Ferreira mixed')
    const unknown: Call = { name: 'no_such_tool', arguments: {} }
    const bad: Call = { name: 'create_task', arguments: { text: 42 } }
    const answers = await batch(token, [
      unknown,
      createTask(1),
      bad,
      createTask(2),
      unknown,
      createTask(3),
      bad,
      createTask(4),
      createTask(5),
    ])
    const writes = [1, 3, 5, 7, 8].map((i) => answers.at(i))
    expect(writes.map((w) => w?.isError)).toEqual([
      false,
      false,
      false,
      true,
      true,
    ])
    for (const i of [0, 2, 4, 6]) {
      expect(answers.at(i)?.isError).toBe(true)
      expect(answers.at(i)?.text).not.toBe(writesUsedSentence(3))
    }
    // A later call on the same token still settles, and is a read.
    const after = await parallel(token, [listRegistry, createTask(6)])
    expect(after.map((a) => a.isError)).toEqual([false, true])
    expect(after.at(1)?.text).toBe(writesUsedSentence(3))
    expect(await tasksBy(token)).toBe(3)
  })
})

describe('never more than the limit', () => {
  const cases: ReadonlyArray<{
    limit: number
    n: number
    how: 'batch' | 'parallel'
  }> = [
    { limit: 1, n: 6, how: 'batch' },
    { limit: 1, n: 6, how: 'parallel' },
    { limit: 4, n: 2, how: 'batch' },
    { limit: 4, n: 4, how: 'parallel' },
    { limit: 2, n: 9, how: 'parallel' },
    { limit: 5, n: 12, how: 'batch' },
  ]

  it.each(cases)(
    'writes: limit $limit, $n calls by $how',
    async ({ limit, n, how }) => {
      await setLimits(120, limit)
      const token = await mint(
        `Achterberg writes ${how} ${String(limit)}/${String(n)}`,
      )
      const run = how === 'batch' ? batch : parallel
      const answers = await run(token, tasks(n))
      expect(tally(answers, writesUsedSentence(limit))).toEqual({
        answered: Math.min(limit, n),
        refused: n - Math.min(limit, n),
        other: 0,
      })
      expect(await tasksBy(token)).toBe(Math.min(limit, n))
    },
  )

  it.each(cases)(
    'calls: limit $limit, $n calls by $how',
    async ({ limit, n, how }) => {
      await setLimits(limit, 50)
      const token = await mint(
        `Achterberg calls ${how} ${String(limit)}/${String(n)}`,
      )
      const run = how === 'batch' ? batch : parallel
      const answers = slowedDown(await run(token, reads(n)), limit)
      const head = slowDownSentence(limit, 30_000).split(' Try again')[0] ?? ''
      expect(tally(answers, head)).toEqual({
        answered: Math.min(limit, n),
        refused: n - Math.min(limit, n),
        other: 0,
      })
    },
  )
})
