import { Effect, Schema } from 'effect'
import { uuid } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { resumeRunProgram } from '#web/lib/ai/chain'
import { causeText } from '../cause-text'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * chain.resume: a chain's waiting run resumed once the card its ask step
 * opened was decided, sent by the decision. The chain is found by the run's
 * task among the app's chains.
 * - Never retried: a run that is not stopped, or that a second resume took,
 *   is refused, and a resume that ran has spent.
 * - The chain's own outcome (done, parked, waiting again, failed) is the
 *   run's; the job only says which.
 */

const resumeChainData = Schema.Struct({ runId: uuid })

export type ResumeChainData = typeof resumeChainData.Type

export const resumeChain: JobDef<ResumeChainData> = {
  name: QUEUES.resumeChain,
  schema: resumeChainData,
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) =>
    resumeRunProgram(data.runId).pipe(
      Effect.map((outcome) => `run ${data.runId}: ${outcome.status}`),
      Effect.catch(
        (failure) =>
          new JobPermanent({
            reason:
              failure._tag === 'ChainNotResumable'
                ? failure.message
                : `Could not resume the run: ${causeText(failure.cause)}`,
          }),
      ),
    ),
}
