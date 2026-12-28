import { Effect, Layer, Schema } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobWithMetadata } from 'pg-boss'
import { JobRateLimited, LEDGER_STATUS, runJob } from './run-job'
import type {
  JobDef,
  JobHost,
  JobOutcome,
  JobRunEnd,
  JobRunLedger,
} from './run-job'

/**
 * Two edges of one attempt with no Postgres: a throttle wait that is not a
 * usable number, and a ledger close that fails while the job settled.
 */

const schema = Schema.Struct({ n: Schema.Number })
type Data = typeof schema.Type
const def = (run: JobDef<Data>['run']): JobDef<Data> => ({
  name: 'test.queue',
  schema,
  run,
})

type Call = {
  readonly call: string
  readonly output?: JobOutcome
  readonly startAfter?: Date
}

const fakeHost = (): { host: JobHost; calls: Array<Call> } => {
  const calls: Array<Call> = []
  return {
    calls,
    host: {
      complete: async (_q, _id, output) =>
        void calls.push({ call: 'complete', output }),
      fail: async (_q, _id, output) =>
        void calls.push({ call: 'fail', output }),
      failTerminal: async (_q, _id, output) =>
        void calls.push({ call: 'failTerminal', output }),
      send: async (_q, _data, startAfter) =>
        void calls.push({ call: 'send', startAfter }),
    },
  }
}

const epoch = new Date(0)
const job = (singletonKey: string | null): JobWithMetadata<object> => ({
  id: 'job-1',
  name: 'test.queue',
  data: { n: 1 },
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

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('runJob — a rate-limit wait that is not a usable number', () => {
  const waits = [Number.NaN, Infinity, -Infinity, Number.MAX_VALUE, -5_000]
  for (const wait of waits)
    for (const key of [null, 'key-1'])
      it(`${String(wait)}, ${key === null ? 'unkeyed' : 'keyed'}: settled rate-limited and re-sent for a real time`, async () => {
        const { host, calls } = fakeHost()
        const closed: Array<JobRunEnd> = []
        const ledger: JobRunLedger = {
          begin: async () => 'run-1',
          end: async (_id, row) => {
            closed.push(row)
            return false
          },
        }
        const before = Date.now()
        await runJob(
          def(() =>
            Effect.fail(
              new JobRateLimited({ reason: 'slow down', retryAfterMs: wait }),
            ),
          ),
          { host, layer: Layer.empty, ledger },
        )([job(key)])

        expect(calls.map((c) => c.call).sort()).toEqual(['complete', 'send'])
        const sent = calls.find((c) => c.call === 'send')?.startAfter
        expect(sent).toBeInstanceOf(Date)
        const at = sent?.getTime() ?? Number.NaN
        expect(Number.isFinite(at)).toBe(true)
        expect(at).toBeGreaterThanOrEqual(before)
        expect(closed.map((r) => [r.status, r.error])).toEqual([
          [LEDGER_STATUS['rate-limited'], 'rate-limited: slow down'],
        ])
      })
})

describe('runJob — a ledger close that fails', () => {
  it('with no close and no breaker, tries once more so the row does not stay running', async () => {
    const { host } = fakeHost()
    const tries: Array<JobRunEnd> = []
    const ledger: JobRunLedger = {
      begin: async () => 'run-1',
      end: async (_id, row) => {
        tries.push(row)
        if (tries.length === 1) throw new Error('connection reset')
        return false
      },
    }
    await runJob(
      def(() => Effect.void),
      { host, layer: Layer.empty, ledger },
    )([job(null)])

    expect(tries).toHaveLength(2)
    expect(tries.at(1)?.status).toBe('succeeded')
  })
})
