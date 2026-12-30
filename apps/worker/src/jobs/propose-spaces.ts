import { Effect, Schema } from 'effect'
import { nonEmpty } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { proposeSpacesProgram } from '#web/lib/spaces/propose-space'
import type { ProposeSpacesInput } from '#web/lib/spaces/propose-space'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * space.propose: the companies that fit nowhere grouped, and one proposed
 * space drafted for each group no earlier proposal holds back, as the
 * member whose placement run sent it. One fixed key, so a burst of runs
 * is one queued job.
 * - Its summary is what it proposed, held back and failed.
 * - Never retried: a failure is reported, and a retry would re-spend.
 */

const proposeSpacesData = Schema.Struct({ userId: nonEmpty })

export type ProposeSpacesData = typeof proposeSpacesData.Type

/** The job's body, with the model seam the test uses. */
export const runProposeSpaces = (
  data: ProposeSpacesData,
  seam: Pick<ProposeSpacesInput, 'model'> = {},
) =>
  proposeSpacesProgram({ memberId: data.userId, ...seam }).pipe(
    Effect.map((r) => r.line),
    Effect.catch((failure) =>
      Effect.fail(new JobPermanent({ reason: failure.message })),
    ),
  )

export const proposeSpaces: JobDef<ProposeSpacesData> = {
  name: QUEUES.proposeSpaces,
  schema: proposeSpacesData,
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) => runProposeSpaces(data),
}
