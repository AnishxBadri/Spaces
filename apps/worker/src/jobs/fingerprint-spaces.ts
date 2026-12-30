import { Effect } from 'effect'
import { emptyObject, scheduled } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { enqueueMissingFingerprintsProgram } from '#web/lib/spaces/fingerprint'
import type { JobDef } from '../run-job'

/**
 * space.fingerprint: one embed queued for every live space with no
 * fingerprint, so the shortlist never reads an empty side for want of a
 * trigger. It never fails; the next tick is its retry.
 */
const fingerprintSpacesData = scheduled(emptyObject, {})

export const fingerprintSpaces: JobDef<typeof fingerprintSpacesData.Type> = {
  name: QUEUES.fingerprintSpaces,
  schema: fingerprintSpacesData,
  run: () =>
    enqueueMissingFingerprintsProgram().pipe(
      Effect.map((sent) => `${String(sent)} fingerprints queued`),
    ),
}
