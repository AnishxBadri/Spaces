import { Effect, Schema } from 'effect'
import { nonEmpty, uuid } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { recheckSpaceProgram } from '#web/lib/ai/recheck-space'
import type { RecheckInput } from '#web/lib/ai/recheck-space'
import { causeText } from '../cause-text'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * space.recheck: after a space's criteria changed, the companies the app
 * placed in it, those near it, those a person filed in it and the records
 * once turned down for it asked again, enqueued only by `Re-check`. The
 * app's own filings follow the answers at once; a pin and a turned-down
 * record other than a company leave a card in Review.
 * - Never retried: a refusal (a space gone or archived) is permanent, and a
 *   retry would re-spend on every company already asked.
 * - A run the daily cap stopped completes, its `ai_run` closed `failed`; a
 *   press after the reset asks only the companies not yet asked.
 */

/** One lane call per company, so hours rather than pg-boss's 15 minutes. */
export const RECHECK_EXPIRE_SECONDS = 4 * 60 * 60

const recheckSpaceData = Schema.Struct({
  spaceId: uuid,
  userId: nonEmpty,
})

export type RecheckSpaceData = typeof recheckSpaceData.Type

/** The job's body, with the model seam the test uses. */
export const runRecheckSpace = (
  data: RecheckSpaceData,
  seam: Pick<RecheckInput, 'model'> = {},
) =>
  recheckSpaceProgram({ ...data, ...seam }).pipe(
    Effect.tap((r) =>
      Effect.sync(() => {
        console.log(
          `[worker] re-check ${data.spaceId}: ${String(r.asked)} asked, ${String(r.added)} added, ${String(r.removed)} removed, ${String(r.proposed)} proposed, ${String(r.skipped)} skipped, ${String(r.failed.length)} failed${r.stopped === null ? '' : `, stopped: ${r.stopped}`}`,
        )
      }),
    ),
    Effect.asVoid,
    Effect.catch(
      (failure) =>
        new JobPermanent({
          reason:
            failure._tag === 'RecheckRefused'
              ? failure.message
              : failure._tag === 'RunWriteFailed'
                ? `Could not record the AI run: ${causeText(failure.cause)}`
                : `Could not read the space or its companies: ${causeText(failure.cause)}`,
        }),
    ),
  )

export const recheckSpace: JobDef<RecheckSpaceData> = {
  name: QUEUES.recheckSpace,
  schema: recheckSpaceData,
  refs: (data) => ({ entityId: data.spaceId }),
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) => runRecheckSpace(data),
}
