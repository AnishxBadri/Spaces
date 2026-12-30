import { Effect } from 'effect'
import { emptyObject, scheduled } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { wakeDecidedWaitsProgram } from '#web/lib/ai/chain-resume'
import type { JobDef } from '../run-job'

/**
 * chain.wake: every waiting chain run whose card is already decided gets one
 * `chain.resume`. The recovery for a decision whose own send did not land;
 * it never fails, and the next tick is its retry.
 */
const wakeChainsData = scheduled(emptyObject, {})

export const wakeChains: JobDef<typeof wakeChainsData.Type> = {
  name: QUEUES.wakeChains,
  schema: wakeChainsData,
  run: () =>
    wakeDecidedWaitsProgram().pipe(
      Effect.map((sent) => `${String(sent)} resumes sent`),
    ),
}
