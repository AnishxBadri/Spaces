import { Effect } from 'effect'
import { dealLinked } from '@spaces/core/writes/events/dispatch'
import type { SetValuesResult } from '@spaces/core/writes/attributes/values'
import { enqueueSourceEmbed } from '#/lib/ai/enqueue-embed'
import { emitDomainEvent } from '#/lib/events/emit'
import { enqueuePlacementsProgram } from '#/lib/spaces/place-enqueue'

/**
 * After a values write commits: the embeddable values it set queued (core
 * hands them back rather than reaching the queue), and the domain events
 * for a deal's new party and an identity the record gained, which may
 * start auto-enrich, and the filing chain for a company whose description
 * a person changed. These fail as they always have.
 * - One copy, so a link runs the same steps whichever surface made it.
 * - Outside the server-fn modules so a test reaches it without a request.
 */
export const afterValuesWrite = Effect.fn('afterValuesWrite')(function* (
  result: Pick<
    SetValuesResult,
    'reembed' | 'dealParties' | 'identityAdded' | 'placeAfter'
  >,
) {
  for (const s of result.reembed)
    yield* Effect.promise(() => enqueueSourceEmbed(s))
  for (const party of result.dealParties)
    yield* Effect.promise(() => emitDomainEvent(dealLinked(party, 'manual')))
  for (const added of result.identityAdded)
    yield* Effect.promise(() => emitDomainEvent(added))
  yield* enqueuePlacementsProgram(result.placeAfter)
})
