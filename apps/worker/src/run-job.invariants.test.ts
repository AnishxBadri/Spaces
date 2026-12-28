import { Effect, Layer, Schema } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobWithMetadata } from 'pg-boss'
import {
  JobPermanent,
  JobRateLimited,
  JobRetryable,
  JobSkipped,
  LEDGER_STATUS,
  runJob,
} from './run-job'
import type {
  BreakerCharge,
  JobClose,
  JobDef,
  JobHost,
  JobOutcomeKind,
  JobRunEnd,
  JobRunLedger,
} from './run-job'

/**
 * What must hold of one attempt whatever the handler, the host and the ledger
 * do: every combination of a small set of each, no Postgres. A fake host is
 * the whole pg-boss surface and a fake ledger the whole `job_run` one.
 */

const schema = Schema.Struct({ n: Schema.Number })
type Data = typeof schema.Type
type Run = JobDef<Data>['run']

const closing: Run = () =>
  Effect.succeed<JobClose>({ summary: 'closed', close: async () => undefined })

/** Each handler, and the outcome the wrapper must settle it as. */
const HANDLERS: ReadonlyArray<{
  readonly name: string
  readonly data: object
  readonly run: Run
  readonly kind: JobOutcomeKind
  readonly closes?: 'ok' | 'throws'
}> = [
  { name: 'returns nothing', data: { n: 1 }, run: () => Effect.void, kind: 'completed' },
  { name: 'returns a line', data: { n: 1 }, run: () => Effect.succeed('did it'), kind: 'completed' },
  {
    name: 'returns a close',
    data: { n: 1 },
    run: closing,
    kind: 'completed',
    closes: 'ok',
  },
  {
    name: 'returns a close that throws',
    data: { n: 1 },
    run: closing,
    kind: 'completed',
    closes: 'throws',
  },
  {
    name: 'fails retryable',
    data: { n: 1 },
    run: () => Effect.fail(new JobRetryable({ reason: 'later' })),
    kind: 'retryable',
  },
  {
    name: 'fails rate-limited',
    data: { n: 1 },
    run: () =>
      Effect.fail(new JobRateLimited({ reason: 'slow', retryAfterMs: 1000 })),
    kind: 'rate-limited',
  },
  {
    name: 'fails rate-limited with a wait that is no time',
    data: { n: 1 },
    run: () =>
      Effect.fail(new JobRateLimited({ reason: 'slow', retryAfterMs: NaN })),
    kind: 'rate-limited',
  },
  {
    name: 'fails permanent',
    data: { n: 1 },
    run: () => Effect.fail(new JobPermanent({ reason: 'never' })),
    kind: 'permanent',
  },
  {
    name: 'is skipped',
    data: { n: 1 },
    run: () => Effect.fail(new JobSkipped({ reason: 'cached' })),
    kind: 'skipped',
  },
  {
    name: 'dies inside its Effect',
    data: { n: 1 },
    run: () => Effect.die(new Error('died')),
    kind: 'defect',
  },
  {
    name: 'throws before returning an Effect',
    data: { n: 1 },
    run: () => {
      throw new Error('threw building the Effect')
    },
    kind: 'defect',
  },
  { name: 'is sent bad data', data: { n: 'x' }, run: () => Effect.void, kind: 'invalid-data' },
]

const HOSTS = ['settles', 'throws'] as const
const KEYS = [null, 'key-1'] as const
const BEGINS = ['opens', 'answers null', 'throws'] as const
const ENDS = ['closes', 'throws once', 'always throws'] as const
const BREAKERS = ['none', 'holds', 'trips'] as const

const epoch = new Date(0)
const job = (data: object, singletonKey: string | null): JobWithMetadata<object> => ({
  id: 'job-1',
  name: 'test.queue',
  data,
  expireInSeconds: 900,
  heartbeatSeconds: null,
  signal: new AbortController().signal,
  priority: 0,
  state: 'active',
  retryLimit: 2,
  retryCount: 0,
  retryDelay: 0,
  retryBackoff: false,
  startAfter: epoch,
  startedOn: epoch,
  singletonKey,
  singletonOn: null,
  deleteAfterSeconds: 604800,
  createdOn: epoch,
  completedOn: null,
  keepUntil: epoch,
  policy: 'standard',
  heartbeatOn: null,
  blocked: false,
  blocking: false,
  pendingDependencies: 0,
  deadLetter: '',
  output: {},
  sourceName: null,
  sourceId: null,
  sourceCreatedOn: null,
  sourceRetryCount: null,
})

type EndCall = {
  readonly row: JobRunEnd
  readonly withClose: boolean
  readonly charge: BreakerCharge | null
  readonly committed: boolean
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runJob — one attempt, every combination', () => {
  for (const handler of HANDLERS)
    for (const hostMode of HOSTS)
      for (const key of KEYS)
        for (const beginMode of BEGINS)
          for (const endMode of ENDS)
            for (const breakerMode of BREAKERS)
              it(`${handler.name} · host ${hostMode} · key ${String(key)} · begin ${beginMode} · end ${endMode} · breaker ${breakerMode}`, async () => {
                const settlements: Array<{ call: string; kind: JobOutcomeKind }> = []
                const sends: Array<string | null> = []
                const settle =
                  (call: string): JobHost['complete'] =>
                  async (_queue, _id, output) => {
                    if (hostMode === 'throws') throw new Error('pg-boss is gone')
                    settlements.push({ call, kind: output.kind })
                  }
                const host: JobHost = {
                  complete: settle('complete'),
                  fail: settle('fail'),
                  failTerminal: settle('failTerminal'),
                  send: async (_queue, _data, _startAfter, options) => {
                    if (hostMode === 'throws') throw new Error('pg-boss is gone')
                    sends.push(options?.singletonKey ?? null)
                  },
                }
                const ends: Array<EndCall> = []
                let begun = 0
                const ledger: JobRunLedger = {
                  begin: async () => {
                    begun += 1
                    if (beginMode === 'throws') throw new Error('no ledger')
                    return beginMode === 'opens' ? 'run-1' : null
                  },
                  // A transaction: the row, the close and the charge commit
                  // together or not at all.
                  end: async (_id, row, close, charge) => {
                    const attempt = ends.length
                    const refused =
                      endMode === 'always throws' ||
                      (endMode === 'throws once' && attempt === 0)
                    const record = (committed: boolean) =>
                      ends.push({
                        row,
                        withClose: close !== null,
                        charge,
                        committed,
                      })
                    if (refused) {
                      record(false)
                      throw new Error('the ledger refused')
                    }
                    // The close's own write is the transaction's: a close that
                    // throws takes the row's update with it.
                    if (close !== null && handler.closes === 'throws') {
                      record(false)
                      throw new Error('the close refused')
                    }
                    record(true)
                    return charge !== null && breakerMode === 'trips'
                  },
                }
                let trips = 0
                const handlerFn = runJob<Data, never>(
                  { name: 'test.queue', schema, run: handler.run },
                  {
                    host,
                    layer: Layer.empty,
                    ledger,
                    ...(breakerMode === 'none'
                      ? {}
                      : {
                          breaker: {
                            integrationId: 'integration-1',
                            group: 'plugin.invented.',
                            onTrip: () => {
                              trips += 1
                            },
                          },
                        }),
                  },
                )

                // Never rejects, whatever broke.
                await expect(
                  handlerFn([job(handler.data, key)]),
                ).resolves.toBeUndefined()

                // One attempt opens at most one row and settles at most once.
                expect(begun).toBe(1)
                expect(settlements.length).toBe(hostMode === 'settles' ? 1 : 0)
                if (hostMode === 'settles') {
                  expect(settlements[0]?.kind).toBe(handler.kind)
                  // A throttle is the only outcome that sends, once, keeping its key.
                  expect(sends).toEqual(
                    handler.kind === 'rate-limited' ? [key] : [],
                  )
                }

                const settled = hostMode === 'settles'
                const completed = settled && handler.kind === 'completed'
                const chargeable =
                  settled &&
                  breakerMode !== 'none' &&
                  !['completed', 'rate-limited', 'skipped'].includes(handler.kind)

                if (beginMode !== 'opens') {
                  // No row, so nothing to close; a completed close still runs once.
                  expect(ends).toEqual([])
                  return
                }

                // An opened row is closed unless the ledger refuses every time.
                const committed = ends.filter((e) => e.committed)
                expect(ends.length).toBeGreaterThanOrEqual(1)
                if (endMode === 'always throws') expect(committed).toEqual([])
                else expect(committed.length).toBe(1)
                // Never more than the first try and one more without the close.
                expect(ends.length).toBeLessThanOrEqual(2)

                // The close rides only a completed attempt, the charge only a
                // failure the plugin owns.
                for (const end of ends) {
                  if (end.withClose) expect(completed).toBe(true)
                  if (end.charge !== null) expect(chargeable).toBe(true)
                }
                const last = committed.at(0)
                if (last !== undefined) {
                  expect(last.row.status).toBe(
                    settled ? LEDGER_STATUS[handler.kind] : 'failed',
                  )
                  if (!settled)
                    expect(last.row.error).toContain('host-unavailable')
                  if (completed && handler.closes === 'throws')
                    expect(last.row.error).toContain('close-failed')
                }

                // The breaker trips at most once, and only on a committed charge.
                const trippedCommit = committed.some(
                  (e) => e.charge !== null && breakerMode === 'trips',
                )
                expect(trips).toBe(trippedCommit ? 1 : 0)
              })
})
