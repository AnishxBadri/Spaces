import { Clock, Effect } from 'effect'
import { emptyObject } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { embedBackfillProgram } from '#web/lib/ai/embed-backfill'
import type {
  BackfillCapped,
  BackfillEmbedFailed,
  EmbedBackfillInput,
} from '#web/lib/ai/embed-backfill'
import { causeText } from '../cause-text'
import { JobPermanent, JobRateLimited, JobRetryable } from '../run-job'
import type { JobDef, JobRetryPolicy } from '../run-job'

/**
 * chunk.embed-backfill: embeds, in batches, every chunk not on the pinned
 * model. Enqueued only by the admin confirming the estimate.
 *
 * Outcome mapping:
 * - done, or no pin → completed
 * - the day's AI cap → `JobRateLimited` until the next UTC midnight plus a
 *   minute's slack (so the resumed run's cap check reads the new day). Earlier
 *   batches are committed; the resumed run selects only what is pending.
 * - the per-run cap → permanent: batches are sized under it, so only a single
 *   oversized chunk stops here, and waiting does not shrink it
 * - provider down / usage row lost / Postgres unreachable → retryable
 * - no key, a wrong width, … → permanent, with `embedMessage`'s sentence
 */

const embedBackfillData = emptyObject

export type EmbedBackfillData = typeof embedBackfillData.Type

/** How long after the cap's reset the resumed run starts. */
export const RESUME_SLACK_MS = 60_000

const RETRYABLE_EMBED_FAILURES = new Set([
  'ProviderCallFailed',
  'UsageWriteFailed',
  'CapReadFailed',
  'EmbeddingPinReadFailed',
  'CredentialReadFailed',
])

const capped = Effect.fn('embedBackfill.capped')(function* (
  err: BackfillCapped,
): Effect.fn.Return<never, JobPermanent | JobRateLimited> {
  const reason = `${String(err.embedded)} chunk(s) embedded, then stopped: ${err.reason}`
  if (err.kind === 'per_run' || err.resetsAt === null)
    return yield* new JobPermanent({ reason })
  const now = yield* Clock.currentTimeMillis
  return yield* new JobRateLimited({
    reason,
    retryAfterMs: Math.max(0, Date.parse(err.resetsAt) - now) + RESUME_SLACK_MS,
  })
})

const embedFailed = (err: BackfillEmbedFailed) => {
  const reason = `${String(err.embedded)} chunk(s) embedded, then: ${err.reason}`
  return RETRYABLE_EMBED_FAILURES.has(err.cause)
    ? Effect.fail(new JobRetryable({ reason }))
    : Effect.fail(new JobPermanent({ reason }))
}

/**
 * A store failure keeps its fixed sentence as the run's reason, since the
 * embeddings settings print a failed run's reason to members; the cause's
 * own words go to the log beside it.
 */
const storeRetry = (sentence: string, cause: unknown) =>
  Effect.sync(() => {
    if (cause !== null)
      console.warn(`[worker] embed backfill: ${sentence}: ${causeText(cause)}`)
  }).pipe(Effect.andThen(Effect.fail(new JobRetryable({ reason: sentence }))))

/** The job's body, with the model seam the test uses. */
export const runEmbedBackfill = (
  _data: EmbedBackfillData,
  seam: EmbedBackfillInput = {},
) =>
  embedBackfillProgram(seam).pipe(
    Effect.tap((r) =>
      Effect.sync(() => {
        console.log(
          `[worker] embed backfill: ${String(r.embedded)} chunk(s) embedded${r.model === null ? '' : ` with ${r.model}`}, ${String(r.skipped)} skipped as sensitive`,
        )
      }),
    ),
    Effect.asVoid,
    Effect.catchTags({
      BackfillCapped: capped,
      BackfillEmbedFailed: embedFailed,
      BackfillReadFailed: (e) => storeRetry(e.message, e.cause),
      BackfillWriteFailed: (e) => storeRetry(e.message, e.cause),
      EmbeddingPinReadFailed: (e) =>
        storeRetry('Could not read the embedding pin', e.cause),
      CapReadFailed: (e) => storeRetry('Could not read the AI cap', e.cause),
      SensitivityReadFailed: (e) =>
        storeRetry('Could not resolve sensitivity', e.cause),
    }),
  )

/**
 * How long one run may stay active before pg-boss expires it; the heartbeat
 * catches a dead worker long before. Under a day because pg-boss refuses an
 * expiry of 24 hours or more, and a refused create leaves no queue.
 */
export const EMBED_BACKFILL_EXPIRE_SECONDS = 23 * 60 * 60

/** Set on the queue at create, as every queue's policy is. */
export const embedBackfillRetry: JobRetryPolicy = {
  limit: 2,
  delaySeconds: 60,
  backoff: true,
}

export const embedBackfill: JobDef<EmbedBackfillData> = {
  name: QUEUES.embedBackfill,
  schema: embedBackfillData,
  retry: embedBackfillRetry,
  run: (data) => runEmbedBackfill(data),
}
