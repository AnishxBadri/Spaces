import { Duration, Effect, Layer, Result, Schema } from 'effect'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { PgBoss } from 'pg-boss'
import { workDraining } from '../drain'
import { db } from '@spaces/db'
import {
  accountConnection,
  importBatch,
  integration,
  spaceWatch,
} from '@spaces/db/schema'
import { runLinePrefix } from '@spaces/core/import/commit'
import { fileJobData } from '@spaces/core/import/dialect'
import type { FileJobData } from '@spaces/core/import/dialect'
import { jsonRecord, jsonValue } from '@spaces/core/json'
import type { Json } from '@spaces/core/json'
import { pluginQueueName } from '@spaces/core/queue/names'
import type { PluginQueueName } from '@spaces/core/queue/names'
import {
  WATCH_TICK_CRON,
  watchRunData,
  watchTickQueue,
} from '@spaces/core/queue/watch'
import type { WatchRunData } from '@spaces/core/queue/watch'
import { ImportRun } from '@spaces/core/writes/ports/import'
import {
  dueWatchesProgram,
  liveSpaceOf,
  watchRunSummary,
  watchRunTallyProgram,
} from '@spaces/core/writes/watches/run'
import { storage } from '@spaces/core/writes/storage'
import {
  ACTION_TARGETS,
  JobPermanent,
  JobRateLimited,
  JobRetryable,
  keyedProviderOf,
} from '@spaces/sdk'
import type {
  CostHook,
  FileInput,
  JobDeclaration,
  JobError,
  Manifest,
} from '@spaces/sdk'
import {
  decodeJobData,
  emptyObject,
  jsonObject,
  nonEmpty,
  uuid,
} from '../job-data'
import { causeText } from '../cause-text'
import { MAX_EXPIRE_SECONDS, createQueue, updateQueue } from '../create-queue'
import { JobSkipped, runJob } from '../run-job'
import type {
  JobBreaker,
  JobClose,
  JobDef,
  JobHost,
  JobRetryPolicy,
  JobRunLedger,
  JobTx,
} from '../run-job'
import { productOfPlugin } from '#web/lib/connections/products'
import { costOf, creditDefaults, guardAction } from './credit'
import type { CreditPolicy } from './credit'
import type { JobInput, JobOutput } from './host'

/**
 * Queue registration: every declared job becomes a pg-boss queue worked
 * through `runJob`, and a schedule job is scheduled at its cron.
 *
 * - Queue names encode ownership: `plugin.<id>.<job>`, and an interactive
 *   job its own `plugin.<id>.<job>.interactive`.
 * - A watch job's queue is `stately`, keyed by watch, with a `.tick` queue
 *   beside it on a one-minute cron that sends each due watch.
 * - Unregistering stops the work and the schedule but never deletes the
 *   queue, so a job sent while the plugin is off waits for it to come back.
 */

/** The pg-boss calls registration makes; the worker passes its `PgBoss`. */
export type PluginBoss = Pick<
  PgBoss,
  | 'createQueue'
  | 'updateQueue'
  | 'work'
  | 'notifyWorker'
  | 'offWork'
  | 'schedule'
  | 'unschedule'
  | 'getSchedules'
  | 'send'
>

export type PluginQueuesOptions = {
  readonly boss: PluginBoss
  /** How `runJob` settles a job; `pgBossHost(boss)` in the worker. */
  readonly host: JobHost
  /** Defaults to the Postgres ledger. */
  readonly ledger?: JobRunLedger
  /** pg-boss's idle poll; its own default when omitted. */
  readonly pollingIntervalSeconds?: number
}

/** One declared job and the queue it is registered on. */
export type PluginQueue = {
  readonly queue: PluginQueueName
  /** The manifest's id: the plugin this queue belongs to. */
  readonly plugin: string
  readonly job: string
  readonly declared: JobDeclaration
  /** An action job's `cost` hook; null when it has none or is not one. */
  readonly cost: CostHook | null
  /** The manifest's defaults for the credit guard's two settings. */
  readonly credit: CreditPolicy
  /**
   * The connections a schedule job runs once per: each member's own, of this
   * provider and, for a product's plugin, that product. Null for a plugin
   * that runs once on its row's one connection.
   */
  readonly members: MemberConnections | null
  /** An action declaring `input: 'payload'`: handed the host's payload, never credit-guarded. */
  readonly payload: boolean
}

/**
 * Runs a wired job: the host's `invoke`. With `connectionId`, on ports bound
 * to that member's connection instead of the row's.
 */
export type Invoke = (
  integrationId: string,
  jobName: string,
  input: JobInput,
  connectionId?: string,
) => Effect.Effect<JobOutput, JobError>

/** The prefix every plugin queue and schedule carries. */
export const PLUGIN_QUEUE_PREFIX = 'plugin.'

/** One plugin's queues, as the breaker groups them: `plugin.<id>.`. */
export const breakerGroup = (pluginId: string): string =>
  `${PLUGIN_QUEUE_PREFIX}${pluginId}.`

/** pg-boss's own default, stated so an upgrade that drops `retry` resets it. */
const DEFAULT_RETRY_LIMIT = 2
const RETRY_DELAY_SECONDS = 30
/** pg-boss's default active-job expiry, for a job with no `timeout`. */
const DEFAULT_EXPIRE_SECONDS = 15 * 60
/** How long past its own timeout an active job may sit before pg-boss expires it. */
const EXPIRE_MARGIN_SECONDS = 60
const SCHEDULE_TZ = 'UTC'

const unitMs = (unit: string): number => {
  switch (unit) {
    case 'ms':
      return 1
    case 's':
      return 1000
    case 'm':
      return 60_000
    case 'h':
      return 3_600_000
    default:
      throw new Error(`not a duration unit: ${unit}`)
  }
}

/** A manifest duration (`60s`, `500ms`, `5m`, `1h`) in milliseconds. */
export const durationMs = (text: string): number => {
  const match = /^(\d+)(ms|s|m|h)$/.exec(text)
  const amount = match?.at(1)
  const unit = match?.at(2)
  if (amount === undefined || unit === undefined)
    throw new Error(`not a manifest duration: ${text}`)
  return Number(amount) * unitMs(unit)
}

/**
 * Whose connections a schedule job runs once per. `product` null is every
 * product of the provider: a keyed provider has one.
 */
export type MemberConnections = {
  readonly provider: string
  readonly product: string | null
}

/**
 * The members' connections a manifest's schedule jobs run on: a keyed
 * provider's, or the product's when the plugin is the one a provider
 * product syncs through (Gmail, Calendar), so every member's own account
 * syncs and not only the one the row binds.
 */
export const memberConnectionsOf = (
  manifest: Manifest,
): MemberConnections | null => {
  const keyed = keyedProviderOf(manifest)
  if (keyed !== null) return { provider: keyed, product: null }
  const provider = manifest.requires?.connection?.provider
  const owned = productOfPlugin(manifest.id)
  return provider !== undefined && owned?.provider === provider ? owned : null
}

/**
 * The queues a manifest declares, one per job. `jobs` is the bundle's job
 * exports, where an action job's `cost` hook lives; without them every job
 * is guarded as one with no `cost` hook.
 */
export const pluginQueues = (
  manifest: Manifest,
  jobs: { readonly [name: string]: unknown } = {},
): ReadonlyArray<PluginQueue> => {
  const credit = creditDefaults(manifest)
  const members = memberConnectionsOf(manifest)
  return Object.entries(manifest.jobs).map(([job, declared]) => ({
    queue: pluginQueueName(manifest.id, job, declared.interactive === true),
    plugin: manifest.id,
    job,
    declared,
    cost:
      declared.trigger === 'action' && Object.hasOwn(jobs, job)
        ? costOf(jobs[job])
        : null,
    credit,
    members,
    payload: declared.trigger === 'action' && declared.input === 'payload',
  }))
}

/** The cron a queue is scheduled at, or null when its job has none. */
const cronOf = (plan: PluginQueue): string | null =>
  plan.declared.trigger === 'schedule' && plan.declared.schedule !== undefined
    ? plan.declared.schedule
    : null

/** A watch job's tick queue; null for any other job. */
const tickOf = (plan: PluginQueue): PluginQueueName | null =>
  plan.declared.trigger === 'watch' ? watchTickQueue(plan.queue) : null

/** The scheduled queues of these plans: what reconciliation keeps. */
export const scheduledQueues = (
  plans: ReadonlyArray<PluginQueue>,
): ReadonlyArray<PluginQueueName> =>
  plans.flatMap((plan) => {
    const tick = tickOf(plan)
    if (tick !== null) return [tick]
    return cronOf(plan) === null ? [] : [plan.queue]
  })

const retryOf = (declared: JobDeclaration): JobRetryPolicy => ({
  limit: declared.retry ?? DEFAULT_RETRY_LIMIT,
  delaySeconds: RETRY_DELAY_SECONDS,
  backoff: true,
})

/** The expiry a manifest `timeout` asks for, before pg-boss's cap. */
const askedExpireSeconds = (timeout: string): number =>
  Math.ceil(durationMs(timeout) / 1000) + EXPIRE_MARGIN_SECONDS

const queueOptions = (declared: JobDeclaration) => {
  const retry = retryOf(declared)
  return {
    retryLimit: retry.limit,
    retryDelay: retry.delaySeconds,
    retryBackoff: retry.backoff,
    expireInSeconds:
      declared.timeout === undefined
        ? DEFAULT_EXPIRE_SECONDS
        : Math.min(askedExpireSeconds(declared.timeout), MAX_EXPIRE_SECONDS),
  }
}

/**
 * The line reporting a job whose `timeout` asks for an expiry pg-boss
 * refuses, so its queue takes the longest pg-boss accepts; null when it fits.
 */
const expiryCapNote = (plan: PluginQueue): string | null => {
  const timeout = plan.declared.timeout
  if (
    timeout === undefined ||
    askedExpireSeconds(timeout) <= MAX_EXPIRE_SECONDS
  )
    return null
  return `[plugins] ${plan.plugin}: job ${plan.job} declares a timeout of ${timeout}, but pg-boss expires a running job in under a day; its queue expires one after ${MAX_EXPIRE_SECONDS} seconds instead`
}

// ---------------------------------------------------------------------------
// The schedule cursor
// ---------------------------------------------------------------------------

/**
 * What a schedule job's next run is handed: its cursor, null before its
 * first, and `connectedAt` — the bound connection's `created_at`, else the
 * row's — which a syncer never fetches before.
 */
export const readScheduleInput = (
  integrationId: string,
  job: string,
): Effect.Effect<
  { readonly cursor: string | null; readonly connectedAt?: string },
  JobRetryable
> =>
  Effect.tryPromise({
    try: () =>
      db
        .select({
          cursors: integration.cursors,
          installedAt: integration.createdAt,
          connectedAt: accountConnection.createdAt,
        })
        .from(integration)
        .leftJoin(
          accountConnection,
          eq(accountConnection.id, integration.connectionId),
        )
        .where(eq(integration.id, integrationId)),
    catch: (error) =>
      new JobRetryable({
        reason: `could not read the ${job} cursor: ${causeText(error)}`,
      }),
  }).pipe(
    Effect.map((rows) => {
      const row = rows.at(0)
      const cursors = row?.cursors ?? {}
      const cursor = Object.hasOwn(cursors, job) ? cursors[job] : null
      const since = row?.connectedAt ?? row?.installedAt
      return since === undefined
        ? { cursor }
        : { cursor, connectedAt: since.toISOString() }
    }),
  )

/** Sets one job's key in `integration.cursors`, leaving the others. */
const writeCursor = async (
  tx: JobTx,
  integrationId: string,
  job: string,
  next: string | null,
): Promise<void> => {
  await tx
    .update(integration)
    .set({
      cursors: sql`coalesce(${integration.cursors}, '{}'::jsonb) || jsonb_build_object(${job}::text, ${next}::text)`,
    })
    .where(eq(integration.id, integrationId))
}

/** One member's connection a run serves. */
type MemberConnection = {
  readonly id: string
  readonly createdAt: Date
  readonly settings: { readonly [key: string]: Json } | null
}

/** The cursor key of one member's run: each connection resumes on its own. */
export const memberCursorKey = (job: string, connectionId: string): string =>
  `${job}@${connectionId}`

/**
 * Where one member's run resumes, and the key a carried cursor leaves:
 * - its own key once it has one;
 * - else, for the connection the row binds, the row's one cursor — the
 *   cursor every run used before each member ran on their own — so an
 *   upgrade re-syncs nothing; the close moves it under the member's key;
 * - else null: the member's first run, from their `connectedAt`.
 */
export const memberCursorOf = (
  cursors: { readonly [key: string]: string | null },
  job: string,
  connectionId: string,
  boundConnectionId: string | null,
): { readonly cursor: string | null; readonly carried: boolean } => {
  const key = memberCursorKey(job, connectionId)
  if (Object.hasOwn(cursors, key))
    return { cursor: cursors[key] ?? null, carried: false }
  if (connectionId === boundConnectionId && Object.hasOwn(cursors, job))
    return { cursor: cursors[job] ?? null, carried: true }
  return { cursor: null, carried: false }
}

const memberConnections = (members: MemberConnections, job: string) =>
  Effect.tryPromise({
    try: (): Promise<Array<MemberConnection>> =>
      db
        .select({
          id: accountConnection.id,
          createdAt: accountConnection.createdAt,
          settings: accountConnection.settings,
        })
        .from(accountConnection)
        .where(
          and(
            eq(accountConnection.provider, members.provider),
            members.product === null
              ? undefined
              : eq(accountConnection.product, members.product),
            eq(accountConnection.status, 'active'),
          ),
        )
        .orderBy(asc(accountConnection.createdAt)),
    catch: (error) =>
      new JobRetryable({
        reason: `could not list the ${job} connections: ${causeText(error)}`,
      }),
  })

const readRow = (integrationId: string, job: string) =>
  Effect.tryPromise({
    try: async () => {
      const row = (
        await db
          .select({
            cursors: integration.cursors,
            connectionId: integration.connectionId,
          })
          .from(integration)
          .where(eq(integration.id, integrationId))
      ).at(0)
      return {
        cursors: row?.cursors ?? {},
        connectionId: row?.connectionId ?? null,
      }
    },
    catch: (error) =>
      new JobRetryable({
        reason: `could not read the ${job} cursors: ${causeText(error)}`,
      }),
  })

/**
 * Refuses a payload action named onto a connection this plugin does not run
 * on: another provider's or product's, or one whose grant is gone.
 */
const memberConnectionFor = (plan: PluginQueue, connectionId: string) =>
  Effect.gen(function* () {
    const members = plan.members
    const held =
      members === null
        ? []
        : yield* Effect.tryPromise({
            try: () =>
              db
                .select({ id: accountConnection.id })
                .from(accountConnection)
                .where(
                  and(
                    eq(accountConnection.id, connectionId),
                    eq(accountConnection.provider, members.provider),
                    members.product === null
                      ? undefined
                      : eq(accountConnection.product, members.product),
                    ne(accountConnection.status, 'revoked'),
                  ),
                ),
            catch: (error) =>
              new JobRetryable({
                reason: `could not read connection ${connectionId}: ${causeText(error)}`,
              }),
          })
    if (held.length === 0)
      return yield* new JobPermanent({
        reason: `${plan.queue} does not run on connection ${connectionId}`,
      })
  })

/** Drops one job's key from `integration.cursors`. */
const dropCursor = async (
  tx: JobTx,
  integrationId: string,
  job: string,
): Promise<void> => {
  await tx
    .update(integration)
    .set({
      cursors: sql`coalesce(${integration.cursors}, '{}'::jsonb) - ${job}::text`,
    })
    .where(eq(integration.id, integrationId))
}

/**
 * A schedule run once per member's active connection, on ports bound to
 * it, each from its own cursor and with its own settings and `connectedAt`:
 * a keyed recorder's key, or a Gmail or Calendar account.
 * - A member whose run fails for good — their grant refused, which the host
 *   marks on their connection — is named in the summary; the others run,
 *   and only the members that succeeded advance and are stamped synced.
 * - A retryable failure fails the whole run: the queue retries it, and every
 *   lane the job writes through is keyed, so a member already done is a
 *   no-op the second time.
 */
export const runMemberSchedule = (
  integrationId: string,
  plan: PluginQueue,
  members: MemberConnections,
  invoke: Invoke,
) =>
  Effect.gen(function* () {
    const connections = yield* memberConnections(members, plan.job)
    const row = yield* readRow(integrationId, plan.job)
    const next: Array<{
      key: string
      cursor: string | null
      connectionId: string
    }> = []
    let carried = false
    const lines: Array<string> = []
    for (const member of connections) {
      const key = memberCursorKey(plan.job, member.id)
      const from = memberCursorOf(
        row.cursors,
        plan.job,
        member.id,
        row.connectionId,
      )
      const out = yield* invoke(
        integrationId,
        plan.job,
        {
          cursor: from.cursor,
          connectedAt: member.createdAt.toISOString(),
          connection: { settings: jsonRecord(member.settings) },
        },
        member.id,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catchTag('JobPermanent', (error) =>
          Effect.succeed({ ok: false as const, reason: error.reason }),
        ),
      )
      if (!out.ok) {
        lines.push(`${member.id}: ${out.reason}`)
        continue
      }
      if (out.value === undefined || !('nextCursor' in out.value)) {
        lines.push(`${member.id}: ${plan.queue} returned no { nextCursor }`)
        continue
      }
      if ('cursorInvalid' in out.value)
        lines.push(
          `${member.id}: cursor invalid, cleared: ${out.value.cursorInvalid}`,
        )
      if (from.carried) carried = true
      next.push({ key, cursor: out.value.nextCursor, connectionId: member.id })
    }
    const result: JobClose = {
      summary: `${next.length} of ${connections.length} connections synced${
        lines.length === 0 ? '' : `; ${lines.join('; ')}`
      }`,
      close: async (tx) => {
        for (const n of next)
          await writeCursor(tx, integrationId, n.key, n.cursor)
        if (carried) await dropCursor(tx, integrationId, plan.job)
        if (next.length > 0)
          await tx
            .update(accountConnection)
            .set({ lastSyncAt: new Date() })
            .where(
              inArray(
                accountConnection.id,
                next.map((n) => n.connectionId),
              ),
            )
      },
    }
    return result
  })

// ---------------------------------------------------------------------------
// JobDefs, by trigger
// ---------------------------------------------------------------------------

// The data shapes below, the tick's and the webhook's are exported for their
// characterisation table; the JobDefs that decode them are built per plugin.
export const actionData = Schema.Struct({ entityId: uuid })
/**
 * What the host sends a payload action: its own caller's prepared input,
 * and the member's connection it runs on (a send from their own mailbox);
 * without one, the row's.
 */
export const payloadActionData = Schema.Struct({
  payload: jsonObject,
  connectionId: Schema.optionalKey(uuid),
})
export const scheduleData = emptyObject
/** What core's dispatcher sends, one shape per `DOMAIN_EVENTS` name. */
const eventBase = {
  entityId: uuid,
  kind: Schema.Literals(ACTION_TARGETS),
  occurredAt: nonEmpty,
}
const party = Schema.Literals(['company', 'person'])
export const eventData = Schema.Struct({
  event: Schema.Union([
    Schema.Struct({ name: Schema.Literal('entity.created'), ...eventBase }),
    Schema.Struct({
      name: Schema.Literal('filed'),
      ...eventBase,
      spaceId: uuid,
    }),
    Schema.Struct({
      name: Schema.Literal('deal.linked'),
      ...eventBase,
      kind: party,
      dealId: uuid,
    }),
    Schema.Struct({
      name: Schema.Literal('identity.added'),
      ...eventBase,
      kind: party,
      key: Schema.Literals(['domain', 'email']),
      value: nonEmpty,
    }),
    Schema.Struct({
      name: Schema.Literal('interaction.logged'),
      ...eventBase,
      kind: party,
      interactionId: uuid,
      interactionKind: Schema.Literals(['meeting', 'call']),
    }),
  ]),
})
/** Exported for its characterisation table. */
export const webhookData = Schema.Struct({
  payload: jsonValue,
  receivedAt: nonEmpty,
})

// ---------------------------------------------------------------------------
// A file job run from its queue
// ---------------------------------------------------------------------------

/** The stored bytes as the stream a file job is handed. */
const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })

/** The same failure, its reason led by `prefix` so the batch page finds it. */
const prefixed = (prefix: string, error: JobError): JobError => {
  switch (error._tag) {
    case 'JobPermanent':
      return new JobPermanent({ reason: `${prefix}${error.reason}` })
    case 'JobRetryable':
      return new JobRetryable({ reason: `${prefix}${error.reason}` })
    case 'JobRateLimited':
      return new JobRateLimited({
        reason: `${prefix}${error.reason}`,
        retryAfterMs: error.retryAfterMs,
      })
  }
}

const stagedRows = (batchId: string) =>
  Effect.tryPromise({
    try: () =>
      db
        .select({ rowCount: importBatch.rowCount })
        .from(importBatch)
        .where(eq(importBatch.id, batchId))
        .then((rows) => rows.at(0)?.rowCount ?? 0),
    catch: (error) =>
      new JobRetryable({
        reason: `could not read import batch ${batchId}: ${causeText(error)}`,
      }),
  })

/**
 * One queued file job: the stored bytes as its stream. With a `batchId` the
 * import wizard is waiting on, the run is scoped to that batch for the
 * Import port, and its line is led by `batch <id> · `, as the commit's is,
 * which is how the batch page finds the reader's run.
 */
export const runFileJob = (
  integrationId: string,
  plan: PluginQueue,
  invoke: Invoke,
  data: FileJobData,
) =>
  Effect.gen(function* () {
    const prefix = data.batchId === undefined ? '' : runLinePrefix(data.batchId)
    const bytes = yield* Effect.tryPromise({
      try: () => storage().getBytes(data.blobSha),
      catch: (error) =>
        new JobRetryable({
          reason: `${prefix}could not read the stored file: ${causeText(error)}`,
        }),
    })
    const input: FileInput = {
      stream: streamOf(bytes),
      filename: data.filename,
      mime: data.mime,
    }
    if (data.batchId === undefined) {
      yield* invoke(integrationId, plan.job, input)
      return
    }
    const batchId = data.batchId
    yield* invoke(integrationId, plan.job, input).pipe(
      Effect.provideService(ImportRun, { batchId }),
      Effect.mapError((error) => prefixed(prefix, error)),
    )
    const rows = yield* stagedRows(batchId).pipe(
      Effect.mapError((error) => prefixed(prefix, error)),
    )
    if (rows === 0)
      return yield* new JobPermanent({
        reason: `${prefix}${plan.queue} read the file and staged no rows`,
      })
    return `${prefix}${rows} rows staged by ${plan.queue}`
  })

// ---------------------------------------------------------------------------
// A watch run, and the tick that sends them
// ---------------------------------------------------------------------------

/** Exported for its characterisation table. */
export const tickData = emptyObject

/** What a watch job hands back, decoded once for the column. */
export const watchState = Schema.Struct({ state: Schema.NullOr(jsonObject) })

const watchFailed = (what: string) => (cause: unknown) =>
  new JobRetryable({ reason: `could not ${what}: ${causeText(cause)}` })

const markWatch = (
  watchId: string,
  set: Partial<typeof spaceWatch.$inferInsert>,
  what: string,
) =>
  Effect.tryPromise({
    try: () => db.update(spaceWatch).set(set).where(eq(spaceWatch.id, watchId)),
    catch: watchFailed(what),
  })

/**
 * One watch run: re-read the row, hand the job its space, settings and
 * state, and write back the state it returns in the transaction closing the
 * `job_run` row — so a run that fails leaves `state` as it was.
 * - A gone watch or an archived space is skipped, never run.
 * - `last_run_at` is stamped as the run starts: that is what keeps the tick
 *   from sending it again in the same slot.
 */
export const runWatchJob = (
  integrationId: string,
  plan: PluginQueue,
  invoke: Invoke,
  data: WatchRunData,
) =>
  Effect.gen(function* () {
    const row = (yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            integrationId: spaceWatch.integrationId,
            spaceId: spaceWatch.spaceId,
            settings: spaceWatch.settings,
            state: spaceWatch.state,
            live: sql<boolean>`${liveSpaceOf(spaceWatch.spaceId)}`,
          })
          .from(spaceWatch)
          .where(eq(spaceWatch.id, data.watchId)),
      catch: watchFailed(`read watch ${data.watchId}`),
    })).at(0)
    if (row === undefined)
      return yield* new JobSkipped({ reason: `watch ${data.watchId} is gone` })
    if (row.integrationId !== integrationId)
      return yield* new JobPermanent({
        reason: `watch ${data.watchId} belongs to another integration`,
      })
    if (!row.live)
      return yield* new JobSkipped({
        reason: `watch ${data.watchId} is paused: its space is archived`,
      })
    const startedAt = new Date()
    yield* markWatch(
      data.watchId,
      { lastRunAt: startedAt, lastStatus: 'running', lastError: null },
      `stamp watch ${data.watchId}`,
    )
    const out = yield* invoke(integrationId, plan.job, {
      watchId: data.watchId,
      spaceId: row.spaceId,
      settings: row.settings,
      state: row.state,
    }).pipe(
      Effect.tapError((error) =>
        markWatch(
          data.watchId,
          { lastStatus: 'failed', lastError: error.reason.slice(0, 1000) },
          `mark watch ${data.watchId} failed`,
        ).pipe(Effect.ignore),
      ),
    )
    const parsed = decodeJobData(watchState, out)
    if (Result.isFailure(parsed))
      return yield* new JobPermanent({
        reason: `${plan.queue} returned no { state } object or null`,
      })
    const state = parsed.success.state
    // The lane's status cell reads this line; a tally that cannot be read
    // never fails the run.
    const tally = yield* watchRunTallyProgram(
      { watchId: data.watchId, integrationId, spaceId: row.spaceId },
      startedAt,
    ).pipe(Effect.orElseSucceed(() => null))
    const result: JobClose = {
      summary: tally === null ? 'done' : watchRunSummary(tally),
      close: async (tx) => {
        await tx
          .update(spaceWatch)
          .set({ state, lastStatus: 'succeeded', lastError: null })
          .where(eq(spaceWatch.id, data.watchId))
      },
    }
    return result
  })

/**
 * One tick: send each of this integration's due watches onto its queue,
 * keyed by watch, so one already waiting is not sent twice.
 */
export const tickWatches = (
  options: Pick<PluginQueuesOptions, 'boss'>,
  integrationId: string,
  queue: PluginQueueName,
  now: Date,
) =>
  Effect.gen(function* () {
    const due = yield* dueWatchesProgram(integrationId, now).pipe(
      Effect.mapError(
        (e) =>
          new JobRetryable({
            reason: `could not read due watches: ${causeText(e.cause)}`,
          }),
      ),
    )
    let sent = 0
    for (const data of due) {
      const id = yield* Effect.tryPromise({
        try: () =>
          options.boss.send(queue, data, { singletonKey: data.watchId }),
        catch: watchFailed(`send watch ${data.watchId}`),
      })
      if (id !== null) sent += 1
    }
    return sent === 0 ? undefined : `sent ${sent} of ${due.length} due`
  })

/** What every plugin JobDef shares: name, retry, timeout, concurrency. */
const common = (plan: PluginQueue) => ({
  name: plan.queue,
  retry: retryOf(plan.declared),
  ...(plan.declared.timeout === undefined
    ? {}
    : { timeout: Duration.millis(durationMs(plan.declared.timeout)) }),
  ...(plan.declared.concurrency === undefined
    ? {}
    : { concurrency: plan.declared.concurrency }),
})

/** Registers one JobDef's worker; generic so each trigger keeps its data type. */
const work = <TData>(
  options: PluginQueuesOptions,
  def: JobDef<TData>,
  concurrency: number,
  breaker: JobBreaker,
): Promise<string> =>
  workDraining(
    options.boss,
    def.name,
    runJob(def, {
      host: options.host,
      layer: Layer.empty,
      breaker,
      ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    }),
    {
      localConcurrency: concurrency,
      ...(options.pollingIntervalSeconds === undefined
        ? {}
        : { pollingIntervalSeconds: options.pollingIntervalSeconds }),
    },
  )

/**
 * Starts the worker for one plan. The job's ports are already built: `invoke`
 * runs it on its cached Layer, so `runJob` provides nothing more.
 */
const workPlan = (
  options: PluginQueuesOptions,
  integrationId: string,
  plan: PluginQueue,
  invoke: Invoke,
  breaker: JobBreaker,
): Promise<string> => {
  const concurrency = plan.declared.concurrency ?? 1
  const integrationRef = { integrationId }
  switch (plan.declared.trigger) {
    case 'action':
      // Send on a draft: no record, so no credit guard and no entity ref.
      if (plan.payload)
        return work(
          options,
          {
            ...common(plan),
            schema: payloadActionData,
            run: (data) =>
              data.connectionId === undefined
                ? invoke(integrationId, plan.job, data).pipe(Effect.asVoid)
                : memberConnectionFor(plan, data.connectionId).pipe(
                    Effect.andThen(
                      invoke(
                        integrationId,
                        plan.job,
                        { payload: data.payload },
                        data.connectionId,
                      ),
                    ),
                    Effect.asVoid,
                  ),
            refs: () => integrationRef,
          },
          concurrency,
          breaker,
        )
      return work(
        options,
        {
          ...common(plan),
          schema: actionData,
          // The credit guard runs first, so a skip makes no provider call.
          run: (data) =>
            guardAction({
              integrationId,
              entityId: data.entityId,
              defaults: plan.credit,
              cost: plan.cost,
            }).pipe(
              Effect.andThen(invoke(integrationId, plan.job, data)),
              Effect.asVoid,
            ),
          refs: (data) => ({ integrationId, entityId: data.entityId }),
        },
        concurrency,
        breaker,
      )
    case 'schedule':
      return work(
        options,
        {
          ...common(plan),
          schema: scheduleData,
          run: () =>
            plan.members !== null
              ? runMemberSchedule(integrationId, plan, plan.members, invoke)
              : Effect.gen(function* () {
                  const input = yield* readScheduleInput(
                    integrationId,
                    plan.job,
                  )
                  const out = yield* invoke(integrationId, plan.job, input)
                  if (out === undefined || !('nextCursor' in out)) {
                    return yield* new JobPermanent({
                      reason: `${plan.queue} returned no { nextCursor }`,
                    })
                  }
                  const next = out.nextCursor
                  const result: JobClose = {
                    summary:
                      'cursorInvalid' in out
                        ? `cursor invalid, cleared: ${out.cursorInvalid}`
                        : `nextCursor ${next ?? 'null'}`,
                    close: (tx) =>
                      writeCursor(tx, integrationId, plan.job, next),
                  }
                  return result
                }),
          refs: () => integrationRef,
        },
        concurrency,
        breaker,
      )
    case 'event':
      return work(
        options,
        {
          ...common(plan),
          schema: eventData,
          run: (data) =>
            invoke(integrationId, plan.job, data).pipe(Effect.asVoid),
          refs: (data) => ({ integrationId, entityId: data.event.entityId }),
        },
        concurrency,
        breaker,
      )
    case 'webhook':
      return work(
        options,
        {
          ...common(plan),
          schema: webhookData,
          run: (data) =>
            invoke(integrationId, plan.job, data).pipe(Effect.asVoid),
          refs: () => integrationRef,
        },
        concurrency,
        breaker,
      )
    case 'file':
      // A queued job cannot carry a stream, so it carries the stored blob's
      // digest and the worker reads the bytes back.
      return work(
        options,
        {
          ...common(plan),
          schema: fileJobData,
          run: (data) => runFileJob(integrationId, plan, invoke, data),
          refs: () => integrationRef,
        },
        concurrency,
        breaker,
      )
    case 'watch':
      return work(
        options,
        {
          ...common(plan),
          schema: watchRunData,
          run: (data) => runWatchJob(integrationId, plan, invoke, data),
          // The space is the entity, so its status stream reaches the space.
          refs: (data) => ({
            integrationId,
            entityId: data.spaceId,
            watchId: data.watchId,
          }),
        },
        concurrency,
        breaker,
      )
  }
}

/**
 * Works a watch job's tick queue. No breaker: a tick is the host's
 * scheduling, never the plugin's work.
 */
const workTick = (
  options: PluginQueuesOptions,
  integrationId: string,
  plan: PluginQueue,
  tick: PluginQueueName,
): Promise<string> =>
  workDraining(
    options.boss,
    tick,
    runJob(
      {
        name: tick,
        schema: tickData,
        run: () =>
          Effect.suspend(() =>
            tickWatches(options, integrationId, plan.queue, new Date()),
          ),
      },
      {
        host: options.host,
        layer: Layer.empty,
        ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
      },
    ),
    options.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: options.pollingIntervalSeconds },
  )

// ---------------------------------------------------------------------------
// Register, unregister, reconcile
// ---------------------------------------------------------------------------

/**
 * Creates each queue (its policy is fixed at create, so `updateQueue` carries
 * retry and expiry to one an earlier boot made), works it, and schedules a
 * schedule job. A schedule queue is `singleton`: two runs never share a cursor.
 * Every queue runs under `breaker`, whose failures count across them all.
 */
export const registerQueues = Effect.fn('registerQueues')(function* (
  options: PluginQueuesOptions,
  integrationId: string,
  plans: ReadonlyArray<PluginQueue>,
  invoke: Invoke,
  breaker: JobBreaker,
) {
  const { boss } = options
  for (const plan of plans) {
    const cron = cronOf(plan)
    const tick = tickOf(plan)
    const queue = queueOptions(plan.declared)
    const capped = expiryCapNote(plan)
    if (capped !== null) yield* Effect.sync(() => console.warn(capped))
    yield* Effect.promise(() =>
      createQueue(boss, plan.queue, {
        policy:
          cron !== null ? 'singleton' : tick !== null ? 'stately' : 'standard',
        ...queue,
      }),
    )
    yield* Effect.promise(() => updateQueue(boss, plan.queue, queue))
    yield* Effect.tryPromise(() =>
      workPlan(options, integrationId, plan, invoke, breaker),
    )
    if (cron !== null) {
      yield* Effect.tryPromise(() =>
        boss.schedule(plan.queue, cron, {}, { tz: SCHEDULE_TZ }),
      )
    }
    if (tick !== null) {
      yield* Effect.promise(() =>
        createQueue(boss, tick, { policy: 'singleton', retryLimit: 0 }),
      )
      yield* Effect.tryPromise(() =>
        workTick(options, integrationId, plan, tick),
      )
      yield* Effect.tryPromise(() =>
        boss.schedule(tick, WATCH_TICK_CRON, {}, { tz: SCHEDULE_TZ }),
      )
    }
  }
})

/** Stops each queue's worker, waiting out a job in flight, and unschedules it. */
export const unregisterQueues = Effect.fn('unregisterQueues')(function* (
  options: PluginQueuesOptions,
  plans: ReadonlyArray<PluginQueue>,
) {
  for (const plan of plans) {
    yield* Effect.tryPromise(() => options.boss.offWork(plan.queue))
    if (cronOf(plan) !== null)
      yield* Effect.tryPromise(() => options.boss.unschedule(plan.queue))
    const tick = tickOf(plan)
    if (tick !== null) {
      yield* Effect.tryPromise(() => options.boss.offWork(tick))
      yield* Effect.tryPromise(() => options.boss.unschedule(tick))
    }
  }
})

/**
 * Unschedules every plugin schedule not in `keep`: a job whose schedule left
 * its manifest, or a plugin no longer wired, stops firing. Never touches a
 * core schedule.
 */
export const reconcileSchedules = Effect.fn('reconcileSchedules')(function* (
  options: PluginQueuesOptions,
  keep: ReadonlySet<string>,
) {
  const schedules = yield* Effect.tryPromise(() => options.boss.getSchedules())
  const dropped: Array<string> = []
  for (const schedule of schedules) {
    if (!schedule.name.startsWith(PLUGIN_QUEUE_PREFIX)) continue
    if (keep.has(schedule.name)) continue
    yield* Effect.tryPromise(() =>
      options.boss.unschedule(schedule.name, schedule.key),
    )
    dropped.push(schedule.name)
  }
  return dropped
})
