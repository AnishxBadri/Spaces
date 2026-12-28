import {
  Cause,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Option,
  Result,
} from 'effect'
import type { Layer } from 'effect'
import { and, count, eq, gt, ne, notLike, or, isNull, sql } from 'drizzle-orm'
import type { JobWithMetadata, PgBoss } from 'pg-boss'
import { db } from '@spaces/db'
import { integration, jobRun } from '@spaces/db/schema'
import { JobPermanent, JobRateLimited, JobRetryable } from '@spaces/sdk'
import type { JobRunStatus } from '@spaces/db/schema/jobs'
import {
  JOB_STATUS_CHANNEL,
  announcesJobStatus,
  encodeJobStatus,
} from '@spaces/core/queue/job-status'
import type { JobStatusEvent } from '@spaces/core/queue/job-status'
import { causeText } from './cause-text'
import { decodeJobData } from './job-data'
import type { JobSchema } from './job-data'

/**
 * The one wrapper every job goes through: parse job.data against the JobDef's
 * schema, provide its Layer plus a JobContext, run the Effect, and resolve
 * each job in the batch explicitly.
 * - `runJob`'s promise must never reject: a rejecting batch handler fails the
 *   whole batch, and an uncaught throw past the wrapper kills the container.
 * - pg-boss settles the batch once the handler resolves, but `complete()` only
 *   touches `active` jobs, so jobs resolved here are left alone.
 * - The only writer of `job_run`: only the wrapper sees a defect or job data
 *   that never parsed, which a self-instrumenting handler cannot.
 */

// ---------------------------------------------------------------------------
// Typed outcomes
// ---------------------------------------------------------------------------

/**
 * The three outcomes are the SDK's classes, not a second set sharing their
 * tags: a plugin job's failure and a core job's are the same class, so
 * `runJob` treats both identically.
 * `JobRetryable` — may succeed on a later attempt; retry handling belongs to
 * the queue's retryLimit/retryBackoff, the wrapper never counts attempts.
 * `JobRateLimited` — a throttle, not a failure: the job is completed and
 * re-sent with `startAfter`, so waiting on someone else's rate limit never
 * burns the retry budget. `JobPermanent` — running it again would produce
 * the same result; fail now, no retry.
 */
export { JobPermanent, JobRateLimited, JobRetryable }

/**
 * The job deliberately did no work: a cache hit or a credit-cap refusal the
 * plugin host decides before an action job runs.
 * - Completed in pg-boss, never retried; the `job_run` row closes `skipped`
 *   with `reason` in `summary`, and the breaker is not charged.
 * - The host's, not the SDK's: a plugin cannot skip itself — `invoke` maps
 *   any error that is not an SDK class to `JobPermanent`.
 */
export class JobSkipped extends Data.TaggedError('JobSkipped')<{
  readonly reason: string
}> {}

export type JobFailure =
  JobRetryable | JobRateLimited | JobPermanent | JobSkipped

export type JobOutcomeKind =
  | 'completed'
  | 'retryable'
  | 'rate-limited'
  | 'permanent'
  | 'skipped'
  | 'invalid-data'
  | 'defect'

/** What the wrapper stores on the pg-boss job row as its output. */
export interface JobOutcome {
  readonly kind: JobOutcomeKind
  readonly queue: string
  readonly attempt: number
  readonly reason: string
}

// ---------------------------------------------------------------------------
// JobContext — provided by the wrapper, never constructed by a tenant
// ---------------------------------------------------------------------------

/**
 * What a tenant is allowed to know about its own invocation. `attempt` and
 * `isFinalAttempt` are the ones that matter: they let a handler tell a retry
 * that is still coming from the last one, which is how extract-document
 * avoids writing a terminal status on an attempt that will run again.
 */
export class JobContext extends Context.Service<
  JobContext,
  {
    readonly queue: string
    readonly jobId: string
    readonly attempt: number
    readonly isFinalAttempt: boolean
  }
>()('spaces/worker/JobContext') {}

// ---------------------------------------------------------------------------
// JobDef
// ---------------------------------------------------------------------------

/** Queue-level retry policy, applied to the queue row — not by the wrapper. */
export interface JobRetryPolicy {
  readonly limit: number
  readonly delaySeconds: number
  readonly backoff: boolean
}

/**
 * Which rows an invocation is about, for the ledger. Declared, not written: a
 * JobDef says where in its own data the ids live, and `runJob` is what puts
 * them on the `job_run` row. Each is optional because each is genuinely
 * absent much of the time — a core job has no integration, a sweep has no
 * entity, and only a watch run has a watch.
 */
export interface JobRunRefs {
  readonly entityId?: string | null
  readonly integrationId?: string | null
  /** The `space_watch` row a watch run is for. */
  readonly watchId?: string | null
}

/**
 * What a successful attempt may say about itself: one line the wrapper writes
 * to `job_run.summary` (the mail poll returns its message counts). A
 * handler with nothing to say returns `void`, and the column stays null.
 */
export type JobSummary = string

/** The transaction a `JobClose` writes in. */
export type JobTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * A success that also writes in the transaction closing its `job_run` row —
 * a schedule job's cursor. `close` runs only for a completed attempt; if it
 * throws, the row still closes, tagged `close-failed:`, and nothing it wrote
 * commits.
 */
export interface JobClose {
  readonly summary: JobSummary | null
  readonly close: (tx: JobTx) => Promise<void>
}

/** What a successful attempt hands back to the wrapper. */
export type JobResult = JobSummary | JobClose | void

export interface JobDef<TData, TServices = never> {
  readonly name: string
  readonly schema: JobSchema<TData>
  readonly run: (
    data: TData,
  ) => Effect.Effect<JobResult, JobFailure, TServices | JobContext>
  readonly retry?: JobRetryPolicy
  readonly timeout?: Duration.Input
  readonly concurrency?: number
  /** Pure: read ids out of the parsed data, touch nothing. */
  readonly refs?: (data: TData) => JobRunRefs
  /**
   * The ids the data does not carry, looked up before the run opens; wins
   * over `refs`. A rejection loses the ids, never the job.
   */
  readonly lookupRefs?: (data: TData) => Promise<JobRunRefs>
}

// ---------------------------------------------------------------------------
// JobHost — the seam the wrapper settles through
// ---------------------------------------------------------------------------

/**
 * Everything `runJob` needs from pg-boss, so the wrapper's own tests drive it
 * against a fake with no Postgres in sight.
 */
export interface JobHost {
  readonly complete: (
    queue: string,
    jobId: string,
    output: JobOutcome,
  ) => Promise<void>
  /** Fails the job, honouring the queue's remaining retries. */
  readonly fail: (
    queue: string,
    jobId: string,
    output: JobOutcome,
  ) => Promise<void>
  /** Fails the job with no further attempt, whatever retries remain. */
  readonly failTerminal: (
    queue: string,
    jobId: string,
    output: JobOutcome,
  ) => Promise<void>
  /**
   * Re-sends a job for later. `singletonKey` carries the original's key, so
   * a keyed job on an `exclusive` queue comes back still holding it.
   */
  readonly send: (
    queue: string,
    data: object,
    startAfter: Date,
    options?: { singletonKey: string },
  ) => Promise<void>
}

/**
 * pg-boss 12 has no terminal-fail primitive: `boss.fail()` always re-inserts
 * the job in `retry` state while `retry_count < retry_limit` (the
 * `forceTerminal` branch of its failJobs CTE is reachable only through the
 * `perJobResults` handler contract). So a permanent failure is `fail()` —
 * which records the error output — followed by `cancel()`, which moves a job
 * that is still pre-completion to `cancelled` and preserves that output. On
 * a job whose retries were already exhausted, `fail()` lands it in `failed`
 * and the `cancel()` is a no-op.
 */
export function pgBossHost(boss: PgBoss): JobHost {
  return {
    complete: async (queue, jobId, output) => {
      await boss.complete(queue, jobId, { ...output })
    },
    fail: async (queue, jobId, output) => {
      await boss.fail(queue, jobId, { ...output })
    },
    failTerminal: async (queue, jobId, output) => {
      await boss.fail(queue, jobId, { ...output })
      await boss.cancel(queue, jobId)
    },
    send: async (queue, data, startAfter, options) => {
      await boss.send(queue, data, { startAfter, ...options })
    },
  }
}

// ---------------------------------------------------------------------------
// job_run — the attempt ledger, written here and nowhere else
// ---------------------------------------------------------------------------

export interface JobRunStart {
  readonly queue: string
  readonly attempt: number
  readonly entityId: string | null
  readonly integrationId: string | null
  readonly watchId: string | null
  readonly startedAt: Date
}

export interface JobRunEnd {
  readonly status: JobRunStatus
  readonly finishedAt: Date
  readonly durationMs: number
  readonly error: string | null
  /** The handler's own line on success; null otherwise. */
  readonly summary: string | null
}

/**
 * The ledger seam, the same bargain `JobHost` makes with pg-boss: the wrapper
 * owns the statements, the seam lets its tests run without Postgres.
 * - `postgresLedger` is the only implementation that ships and is deliberately
 *   not exported: its `insert into job_run` must be the only one in the repo
 *   (a source-scanning test asserts it).
 */
export interface JobRunLedger {
  /** Opens the row in `running`; null means the ledger is unavailable. */
  readonly begin: (row: JobRunStart) => Promise<string | null>
  /**
   * Closes the row. `close` and `charge`, when given, commit with it or not
   * at all. Resolves true when this charge tripped the breaker.
   */
  readonly end: (
    id: string,
    row: JobRunEnd,
    close: JobClose['close'] | null,
    charge: BreakerCharge | null,
  ) => Promise<boolean>
}

// ---------------------------------------------------------------------------
// The plugin breaker — charged in the transaction that closes the row
// ---------------------------------------------------------------------------

/** What a failed attempt on a plugin's queues is charged to. */
export interface BreakerCharge {
  readonly integrationId: string
  /** The queue-name prefix failures are counted over: `plugin.<id>.`. */
  readonly group: string
}

/**
 * A plugin queue's breaker, handed to `runJob` by the plugin host.
 * - `onTrip` runs once, after the tripping row commits. It must not wait on
 *   the queue it is called from: `offWork` waits out the very job calling it.
 */
export interface JobBreaker extends BreakerCharge {
  readonly onTrip: () => void
}

export const BREAKER_FAILURES = 5
const BREAKER_WINDOW_SECONDS = 60 * 60
export const BREAKER_REASON = `${BREAKER_FAILURES} failures in an hour`

/**
 * Charges one failed attempt: `error_count + 1` and `last_error`, then trips
 * the integration to `disabled` (leaving `enabled` alone) on the fifth.
 * - The count is failures on `group`'s queues in the trailing hour since the
 *   group's last success: five in a row, and a success resets the streak.
 *   Only rows stamped with the charged integration count, so a watch tick
 *   (the host's scheduling, stamped with none) never resets the streak.
 * - `error_count` must have reached five too: a reset zeroes it, so the
 *   failures that tripped the breaker never trip it again.
 * - A throttle (`rate-limited:`) is not a failure and is never counted.
 * - The first update takes the integration's row lock, so two attempts of
 *   one plugin closing at once count one after the other.
 * - A tripped row keeps its reason: later charges only add to the count.
 */
async function chargeBreaker(
  tx: JobTx,
  charge: BreakerCharge,
  error: string,
): Promise<boolean> {
  const charged = (
    await tx
      .update(integration)
      .set({
        errorCount: sql`${integration.errorCount} + 1`,
        lastError: sql`case when ${integration.status} = 'disabled' then ${integration.lastError} else ${error.slice(0, 500)} end`,
      })
      .where(eq(integration.id, charge.integrationId))
      .returning({
        status: integration.status,
        enabled: integration.enabled,
        errorCount: integration.errorCount,
      })
  ).at(0)
  if (charged === undefined || charged.status === 'disabled') return false
  if (!charged.enabled || charged.errorCount < BREAKER_FAILURES) return false

  const inGroup = and(
    sql`starts_with(${jobRun.queue}, ${charge.group})`,
    eq(jobRun.integrationId, charge.integrationId),
  )
  const lastSuccess = tx
    .select({ at: sql`max(${jobRun.finishedAt})` })
    .from(jobRun)
    .where(and(inGroup, eq(jobRun.status, 'succeeded')))
  const failures =
    (
      await tx
        .select({ n: count() })
        .from(jobRun)
        .where(
          and(
            inGroup,
            eq(jobRun.status, 'failed'),
            or(isNull(jobRun.error), notLike(jobRun.error, 'rate-limited:%')),
            gt(
              jobRun.finishedAt,
              sql`now() - make_interval(secs => ${BREAKER_WINDOW_SECONDS})`,
            ),
            gt(
              jobRun.finishedAt,
              sql`coalesce((${lastSuccess}), '-infinity'::timestamptz)`,
            ),
          ),
        )
    ).at(0)?.n ?? 0
  if (failures < BREAKER_FAILURES) return false

  const tripped = await tx
    .update(integration)
    .set({ status: 'disabled', lastError: BREAKER_REASON })
    .where(
      and(
        eq(integration.id, charge.integrationId),
        ne(integration.status, 'disabled'),
      ),
    )
    .returning({ id: integration.id })
  return tripped.length > 0
}

/**
 * Charges one failure a core job met inside a plugin's provider — a storage
 * sync's dead token — the way a failed attempt on the plugin's own queues is.
 * - In its own transaction: the core job's `job_run` row is not the plugin's.
 * - Never throws; a failed charge is logged and the job's outcome stands.
 */
export async function chargePluginBreaker(
  breaker: JobBreaker,
  error: string,
): Promise<void> {
  let tripped = false
  try {
    tripped = await db.transaction((tx) => chargeBreaker(tx, breaker, error))
  } catch (err) {
    console.error(
      `[worker] ${breaker.group}: could not charge the breaker — ${causeText(err)}`,
    )
    return
  }
  if (!tripped) return
  try {
    breaker.onTrip()
  } catch (err) {
    console.error(
      `[worker] ${breaker.group}: the breaker tripped and its handler threw — ${causeText(err)}`,
    )
  }
}

/**
 * Only a failure the plugin owns is charged: never a throttle, a skip or a
 * lost host.
 */
const chargeable = (settled: JobOutcome | null): boolean =>
  settled !== null &&
  settled.kind !== 'completed' &&
  settled.kind !== 'rate-limited' &&
  settled.kind !== 'skipped'

/**
 * The wrapper's typed outcome → the ledger's status, and the only mapping to
 * `skipped`. Explicit rather than derived, because three of these are
 * judgement calls:
 *
 *  - `retryable` is `failed`. The attempt failed; that pg-boss will hand the
 *    job out again is the *next* attempt's row, not this one's.
 *  - `invalid-data` is `failed` and not a category of its own: from the
 *    ledger's side a job whose data never parsed is an attempt that did no
 *    work, and the `invalid-data:` tag in `error` is what tells them apart.
 *  - `rate-limited` is `failed` too, tagged `rate-limited:`. The work did not
 *    happen, so calling it `succeeded` would inflate every success count on
 *    the Integrations page. It is not `skipped`, which is the host's cache
 *    hits and cap refusals (`JobSkipped`). What makes a throttle different —
 *    it is re-sent rather than retried, so it never burns the retry budget —
 *    lives in pg-boss, not here.
 */
export const LEDGER_STATUS: Record<JobOutcomeKind, JobRunStatus> = {
  completed: 'succeeded',
  retryable: 'failed',
  'rate-limited': 'failed',
  permanent: 'failed',
  skipped: 'skipped',
  'invalid-data': 'failed',
  defect: 'failed',
}

/** `pg_notify` inside `tx`, so it is delivered only if `tx` commits. */
async function announce(tx: JobTx, event: JobStatusEvent): Promise<void> {
  if (!announcesJobStatus(event.queue)) return
  await tx.execute(
    sql`select pg_notify(${JOB_STATUS_CHANNEL}, ${encodeJobStatus(event)})`,
  )
}

/**
 * Opens and closes the row; a plugin queue's row is also announced on
 * `job_status` from the same transaction.
 */
const postgresLedger: JobRunLedger = {
  begin: (row) =>
    db.transaction(async (tx) => {
      const opened = (
        await tx
          .insert(jobRun)
          .values({
            queue: row.queue,
            attempt: row.attempt,
            entityId: row.entityId,
            integrationId: row.integrationId,
            watchId: row.watchId,
            startedAt: row.startedAt,
            status: 'running',
          })
          .returning({ id: jobRun.id })
      ).at(0)
      if (opened === undefined) return null
      await announce(tx, {
        jobRunId: opened.id,
        queue: row.queue,
        integrationId: row.integrationId,
        entityId: row.entityId,
        ...(row.watchId === null ? {} : { watchId: row.watchId }),
        status: 'running',
        startedAt: row.startedAt.toISOString(),
        summary: null,
        error: null,
      })
      return opened.id
    }),
  end: (id, row, close, charge) =>
    db.transaction(async (tx) => {
      const closed = (
        await tx.update(jobRun).set(row).where(eq(jobRun.id, id)).returning({
          queue: jobRun.queue,
          integrationId: jobRun.integrationId,
          entityId: jobRun.entityId,
          watchId: jobRun.watchId,
          startedAt: jobRun.startedAt,
        })
      ).at(0)
      if (close !== null) await close(tx)
      const tripped =
        charge === null
          ? false
          : await chargeBreaker(tx, charge, row.error ?? row.status)
      if (closed !== undefined)
        await announce(tx, {
          jobRunId: id,
          queue: closed.queue,
          integrationId: closed.integrationId,
          entityId: closed.entityId,
          ...(closed.watchId === null ? {} : { watchId: closed.watchId }),
          status: row.status,
          startedAt: closed.startedAt.toISOString(),
          summary: row.summary,
          error: row.error,
        })
      return tripped
    }),
}

/**
 * The ledger is bookkeeping, never a reason a job fails: a Postgres that
 * cannot take the row must not take the extraction down with it. Every call
 * into it is swallowed and logged, and a run whose `begin` failed simply has
 * no row to close.
 */
async function beginRun(
  ledger: JobRunLedger,
  row: JobRunStart,
): Promise<string | null> {
  try {
    return await ledger.begin(row)
  } catch (err) {
    console.error(
      `[worker] ${row.queue}: could not open a job_run row — ${causeText(err)}`,
    )
    return null
  }
}

async function endRun(
  ledger: JobRunLedger,
  runId: string | null,
  startedAt: Date,
  settled: JobOutcome | null,
  hostError: unknown,
  summary: string | null,
  close: JobClose['close'] | null,
  breaker: JobBreaker | null,
): Promise<void> {
  // Only a completed attempt closes with its write.
  const commit = settled?.kind === 'completed' ? close : null
  const charge: BreakerCharge | null =
    breaker !== null && chargeable(settled)
      ? { integrationId: breaker.integrationId, group: breaker.group }
      : null
  if (runId === null) {
    if (commit !== null) await closeWithoutRow(commit)
    return
  }
  const finishedAt = new Date()
  const row: JobRunEnd = {
    // No settlement means the host itself failed below; the attempt did
    // happen, and leaving the row in `running` would make it look like a
    // worker that died.
    status: settled === null ? 'failed' : LEDGER_STATUS[settled.kind],
    finishedAt,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    error: ledgerError(settled, hostError),
    summary: ledgerSummary(settled, summary),
  }
  let tripped = false
  try {
    tripped = await ledger.end(runId, row, commit, charge)
  } catch (err) {
    console.error(
      `[worker] could not close job_run ${runId} — ${causeText(err)}`,
    )
    // Whatever failed (the close's write, the charge's, the notify or the
    // update itself) took the row's update with it: close the row once more
    // with nothing else, so it does not sit in `running`.
    try {
      await ledger.end(
        runId,
        commit === null
          ? row
          : {
              ...row,
              error: `close-failed: ${causeText(err)}`,
            },
        null,
        null,
      )
    } catch (again) {
      console.error(
        `[worker] could not close job_run ${runId} — ${causeText(again)}`,
      )
    }
  }
  if (!tripped || breaker === null) return
  try {
    breaker.onTrip()
  } catch (err) {
    console.error(
      `[worker] ${breaker.group}: the breaker tripped and its handler threw — ${causeText(err)}`,
    )
  }
}

/** A completed attempt whose ledger row never opened still commits its write. */
async function closeWithoutRow(close: JobClose['close']): Promise<void> {
  try {
    await db.transaction(close)
  } catch (err) {
    console.error(`[worker] a job's closing write failed — ${causeText(err)}`)
  }
}

const isJobClose = (result: JobResult): result is JobClose =>
  typeof result === 'object'

/**
 * The wrapper's typed tag, then its reason: a per-attempt classification,
 * uniform across queues, on a ledger that gets pruned. Not redundant with
 * the operator-facing text a tenant keeps on its own row
 * (`document.extraction_error`), which is one document's current state.
 */
function ledgerError(
  settled: JobOutcome | null,
  hostError: unknown,
): string | null {
  if (settled === null) return `host-unavailable: ${causeText(hostError)}`
  if (settled.kind === 'completed' || settled.kind === 'skipped') return null
  return `${settled.kind}: ${settled.reason}`.slice(0, 1000)
}

/**
 * A completed attempt's own line, or a skip's reason: a skip is not an
 * error, and `summary` is what the attempt did — here, why it did nothing.
 */
function ledgerSummary(
  settled: JobOutcome | null,
  summary: string | null,
): string | null {
  if (settled?.kind === 'completed') return summary
  if (settled?.kind === 'skipped') return settled.reason.slice(0, 1000)
  return null
}

/**
 * Wraps the host so the wrapper knows how the attempt was actually settled,
 * without threading a return value through every branch below. The note is
 * taken *after* the delegate resolves, so a host that throws leaves no
 * settlement and the row says `host-unavailable` rather than claiming an
 * outcome pg-boss was never told about. `send` is not a settlement — a
 * rate-limited job is re-sent and then completed, and it is the `complete`
 * that records it.
 */
function recordSettlement(
  host: JobHost,
  note: (o: JobOutcome) => void,
): JobHost {
  return {
    complete: async (queue, jobId, output) => {
      await host.complete(queue, jobId, output)
      note(output)
    },
    fail: async (queue, jobId, output) => {
      await host.fail(queue, jobId, output)
      note(output)
    },
    failTerminal: async (queue, jobId, output) => {
      await host.failTerminal(queue, jobId, output)
      note(output)
    },
    send: (queue, data, startAfter, options) =>
      options === undefined
        ? host.send(queue, data, startAfter)
        : host.send(queue, data, startAfter, options),
  }
}

// ---------------------------------------------------------------------------
// runJob
// ---------------------------------------------------------------------------

export interface RunJobOptions<TServices> {
  readonly host: JobHost
  readonly layer: Layer.Layer<TServices>
  /** Defaults to the Postgres ledger; tests hand it a recorder instead. */
  readonly ledger?: JobRunLedger
  /** A plugin queue's breaker; a core queue has none. */
  readonly breaker?: JobBreaker
}

/** The pg-boss batch handler for a JobDef. Its promise never rejects. */
export function runJob<TData, TServices>(
  def: JobDef<TData, TServices>,
  options: RunJobOptions<TServices>,
): (jobs: Array<JobWithMetadata<object>>) => Promise<void> {
  return async (jobs) => {
    for (const job of jobs) await settle(def, options, job)
  }
}

async function settle<TData, TServices>(
  def: JobDef<TData, TServices>,
  options: RunJobOptions<TServices>,
  job: JobWithMetadata<object>,
): Promise<void> {
  const queue = def.name
  // retry_count is incremented when pg-boss hands a retried job back out, so
  // the first run sees 0 and the last one sees retry_limit.
  const attempt = job.retryCount + 1
  const isFinalAttempt = job.retryCount >= job.retryLimit
  const outcome = (kind: JobOutcomeKind, reason: string): JobOutcome => ({
    kind,
    queue,
    attempt,
    reason,
  })

  // One row per attempt, opened before the work and closed in the `finally`
  // below, so a handler that returns through any of the eight branches — or
  // through none of them — still leaves the ledger a finished row.
  const startedAt = new Date()
  const parsed = decodeJobData(def.schema, job.data)
  const refs = Result.isSuccess(parsed) ? await refsOf(def, parsed.success) : {}
  const ledger = options.ledger ?? postgresLedger
  const runId = await beginRun(ledger, {
    queue,
    attempt,
    startedAt,
    entityId: refs.entityId ?? null,
    // A queue run under a breaker always stamps its integration, even when the
    // data failed the schema: the breaker counts only rows that carry it.
    integrationId: refs.integrationId ?? options.breaker?.integrationId ?? null,
    watchId: refs.watchId ?? null,
  })
  // A holder, not a `let`: a variable only ever assigned inside a callback
  // narrows to its initial `null` at every later read.
  const recorded: { outcome: JobOutcome | null } = { outcome: null }
  const host = recordSettlement(options.host, (o) => {
    recorded.outcome = o
  })
  let hostError: unknown = null
  let summary: string | null = null
  let close: JobClose['close'] | null = null

  try {
    if (Result.isFailure(parsed)) {
      const issues = parsed.failure
      console.error(
        `[worker] ${queue} ${job.id}: job data failed the schema — ${issues}`,
      )
      await host.failTerminal(queue, job.id, outcome('invalid-data', issues))
      return
    }

    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withTimeout(
          def,
          Effect.provideService(
            // Suspended so a `run` that throws while building its Effect is a
            // defect in the Exit, not a host failure caught below.
            Effect.suspend(() => def.run(parsed.success)),
            JobContext,
            JobContext.of({ queue, jobId: job.id, attempt, isFinalAttempt }),
          ),
        ),
        options.layer,
      ),
    )

    if (Exit.isSuccess(exit)) {
      const result = exit.value
      if (isJobClose(result)) {
        summary = result.summary
        close = result.close
      } else {
        summary = typeof result === 'string' ? result : null
      }
      await host.complete(queue, job.id, outcome('completed', summary ?? 'ok'))
      return
    }

    const failure = Cause.findErrorOption(exit.cause)
    if (Option.isSome(failure)) {
      await resolveFailure(host, queue, job, failure.value, outcome)
      return
    }

    // No typed failure in the cause: either the fiber was interrupted (worker
    // shutdown — the job deserves another run) or the handler threw something
    // the type said it would not, which must never escape the wrapper.
    if (Cause.hasInterrupts(exit.cause)) {
      const reason = 'handler was interrupted'
      console.warn(
        `[worker] ${queue} ${job.id}: ${reason} (attempt ${attempt})`,
      )
      await host.fail(queue, job.id, outcome('retryable', reason))
      return
    }

    const defect = Cause.squash(exit.cause)
    const reason =
      defect instanceof Error ? defect.message : Cause.pretty(exit.cause)
    console.error(
      `[worker] ${queue} ${job.id}: defect on attempt ${attempt} — ${reason}`,
      defect,
    )
    await host.failTerminal(queue, job.id, outcome('defect', reason))
  } catch (err) {
    // The host itself failed (Postgres went away mid-settlement). Nothing left
    // to do but say so: pg-boss's own expiry will reclaim the job, and
    // rejecting here would take the rest of the batch with it.
    hostError = err
    console.error(
      `[worker] ${queue} ${job.id}: could not resolve the job — leaving it to pg-boss`,
      err,
    )
  } finally {
    await endRun(
      ledger,
      runId,
      startedAt,
      recorded.outcome,
      hostError,
      summary,
      close,
      options.breaker ?? null,
    )
  }
}

/** `def.refs` and `def.lookupRefs` are a tenant's; a throw or rejection must not cost a job. */
async function refsOf<TData, TServices>(
  def: JobDef<TData, TServices>,
  data: TData,
): Promise<JobRunRefs> {
  const read = def.lookupRefs ?? def.refs
  if (read === undefined) return {}
  try {
    return await read(data)
  } catch (err) {
    console.error(
      `[worker] ${def.name}: refs() threw — the job_run row loses its ids: ${causeText(err)}`,
    )
    return {}
  }
}

function withTimeout<TData, TServices>(
  def: JobDef<TData, TServices>,
  effect: Effect.Effect<JobResult, JobFailure, TServices>,
): Effect.Effect<JobResult, JobFailure, TServices> {
  const duration = def.timeout
  if (duration === undefined) return effect
  return Effect.timeoutOrElse(effect, {
    duration,
    orElse: () =>
      Effect.fail(
        new JobRetryable({
          reason: `handler exceeded its ${Duration.format(Duration.fromInputUnsafe(duration))} timeout and was interrupted`,
        }),
      ),
  })
}

/** A throttled job waits at least this when its wait is not a number. */
const THROTTLE_FALLBACK_MS = 60_000
/** And at most this, so a provider's (or a plugin's) wild hint still dates the re-send. */
const THROTTLE_CEILING_MS = 24 * 60 * 60_000

/**
 * A plugin's `retryAfterMs` as a wait a Date can hold: NaN would make an
 * Invalid Date whose `toISOString` throws mid-settlement, leaving the job
 * active until pg-boss expires it. Negative is now.
 */
export const throttleWait = (ms: number): number =>
  Number.isNaN(ms)
    ? THROTTLE_FALLBACK_MS
    : Math.min(Math.max(ms, 0), THROTTLE_CEILING_MS)

async function resolveFailure(
  host: JobHost,
  queue: string,
  job: JobWithMetadata<object>,
  failure: JobFailure,
  outcome: (kind: JobOutcomeKind, reason: string) => JobOutcome,
): Promise<void> {
  switch (failure._tag) {
    case 'JobRetryable': {
      console.warn(`[worker] ${queue} ${job.id}: ${failure.reason} (retryable)`)
      await host.fail(queue, job.id, outcome('retryable', failure.reason))
      return
    }
    case 'JobRateLimited': {
      const startAfter = new Date(
        Date.now() + throttleWait(failure.retryAfterMs),
      )
      console.warn(
        `[worker] ${queue} ${job.id}: ${failure.reason} — re-sent for ${startAfter.toISOString()}`,
      )
      const key = job.singletonKey
      if (key === null) {
        await host.send(queue, job.data, startAfter)
        await host.complete(
          queue,
          job.id,
          outcome('rate-limited', failure.reason),
        )
        return
      }
      // A keyed job re-sends with its key, and on an `exclusive` queue this
      // job holds that key until it leaves `active` — a send first would be
      // refused as a duplicate and the job would vanish. So settle first,
      // re-send after; a failed send then loses the job instead of leaving it
      // to expire, which for a keyed job is a press of its button away.
      await host.complete(
        queue,
        job.id,
        outcome('rate-limited', failure.reason),
      )
      await host.send(queue, job.data, startAfter, { singletonKey: key })
      return
    }
    case 'JobSkipped': {
      console.log(
        `[worker] ${queue} ${job.id}: skipped, 0 credits — ${failure.reason}`,
      )
      await host.complete(queue, job.id, outcome('skipped', failure.reason))
      return
    }
    case 'JobPermanent': {
      console.error(
        `[worker] ${queue} ${job.id}: ${failure.reason} (permanent)`,
      )
      await host.failTerminal(
        queue,
        job.id,
        outcome('permanent', failure.reason),
      )
      return
    }
  }
}
