import { Effect, Schema } from 'effect'
import { nonEmpty, uuid } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { placeCompanyProgram, placeMessage } from '#web/lib/spaces/place'
import type { PlaceCompanyInput } from '#web/lib/spaces/place'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * entity.place: the filing chain for one company, as the member its trigger
 * named. Sent after commit by the company's triggers and its Suggest spaces
 * press, keyed on the company.
 * - Its summary is the run's line, which the press toasts.
 * - Never retried: a failure is reported, and a retry would re-spend.
 */

const placeEntityData = Schema.Struct({
  entityId: uuid,
  userId: nonEmpty,
})

export type PlaceEntityData = typeof placeEntityData.Type

/** The job's body, with the model seam the test uses. */
export const runPlaceEntity = (
  data: PlaceEntityData,
  seam: Pick<PlaceCompanyInput, 'model'> = {},
) =>
  placeCompanyProgram({
    companyId: data.entityId,
    memberId: data.userId,
    ...seam,
  }).pipe(
    Effect.tap((r) =>
      Effect.sync(() => {
        console.log(`[worker] place ${data.entityId}: ${r.status} · ${r.line}`)
      }),
    ),
    Effect.map((r) => r.line),
    Effect.catch((failure) =>
      Effect.fail(new JobPermanent({ reason: placeMessage(failure) })),
    ),
  )

export const placeEntity: JobDef<PlaceEntityData> = {
  name: QUEUES.placeEntity,
  schema: placeEntityData,
  refs: (data) => ({ entityId: data.entityId }),
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) => runPlaceEntity(data),
}
