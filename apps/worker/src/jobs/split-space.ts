import { Effect, Schema } from 'effect'
import { nonEmpty } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { splitSpaceProgram } from '#web/lib/spaces/split-space'
import type { SplitSpaceJobInput } from '#web/lib/spaces/split-space'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * space.split: one crowded space's companies grouped, and one proposed
 * split drafted when a group stands apart from the rest, as the member
 * whose placement run sent it. Keyed by the space, so a burst of
 * placements there is one queued job.
 * - Its summary is what it found or proposed.
 * - Never retried: a failure is reported, and a retry would re-spend.
 */

const splitSpaceData = Schema.Struct({ userId: nonEmpty, spaceId: nonEmpty })

export type SplitSpaceData = typeof splitSpaceData.Type

/** The job's body, with the model seam the test uses. */
export const runSplitSpace = (
  data: SplitSpaceData,
  seam: Pick<SplitSpaceJobInput, 'model'> = {},
) =>
  splitSpaceProgram({
    memberId: data.userId,
    spaceId: data.spaceId,
    ...seam,
  }).pipe(
    Effect.map((r) => r.line),
    Effect.catch((failure) =>
      Effect.fail(new JobPermanent({ reason: failure.message })),
    ),
  )

export const splitSpace: JobDef<SplitSpaceData> = {
  name: QUEUES.splitSpace,
  schema: splitSpaceData,
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) => runSplitSpace(data),
}
