import { Effect } from 'effect'
import { db } from '@spaces/db'
import { activity } from '@spaces/db/schema/activity'
import {
  isFilingRefusal,
  keepPlacement,
  markPlacementWrong,
  setPlacementExample,
} from '@spaces/core/writes/filings/write'
import type {
  FilingRefusal,
  PlacementVerdict,
} from '@spaces/core/writes/filings/write'
import { readIfNotes } from '#/lib/notes/filing'
import { serverQueryFailed } from '#/lib/server/query'
import type { ServerQueryFailed } from '#/lib/server/query'
import type { Tx } from '@spaces/core/writes/attributes/values'
import { restampUntagged } from './tag'
import { enqueueSpaceFingerprintsProgram } from './fingerprint'

/**
 * A person's verdict on how a record is filed in a space: `Keep` makes the
 * app's placement their pin, `Wrong` takes it out and keeps it out until the
 * space's criteria change, and `Example` marks a pinned company one of the
 * space's examples. Any member may give one on a record they can read.
 * - Outside the server-fn module so tests call the programs without a request.
 */

/** One transaction, its refusals kept typed and anything else the area's line. */
const inTx = <T>(run: (tx: Tx) => Promise<T>) =>
  Effect.tryPromise({
    try: () => db.transaction(run),
    catch: (cause): FilingRefusal | ServerQueryFailed =>
      isFilingRefusal(cause) ? cause : serverQueryFailed(cause, 'saveSpace'),
  })

/** `Keep`: the app's placement becomes the presser's pin; a pin stays as it is. */
export const pinPlacementProgram = Effect.fn('pinPlacementProgram')(function* (
  v: PlacementVerdict,
) {
  yield* readIfNotes(v.actorId, [v.entityId])
  return yield* inTx((tx) => keepPlacement(tx, v))
})

/**
 * `Wrong`: the app's placement goes, with the person's refusal and a
 * `space.untagged` history line naming it; the record's sensitivity is
 * lowered after the commit, as an untag's is.
 */
export const markPlacementWrongProgram = Effect.fn('markPlacementWrongProgram')(
  function* (v: PlacementVerdict) {
    yield* readIfNotes(v.actorId, [v.entityId])
    const { suggestionId } = yield* inTx(async (tx) => {
      const refused = await markPlacementWrong(tx, v)
      await tx.insert(activity).values({
        actorId: v.actorId,
        verb: 'space.untagged',
        subjectEntityId: v.entityId,
        objectEntityId: v.spaceId,
        meta: { suggestionId: refused.suggestionId },
      })
      return refused
    })
    yield* Effect.promise(() => restampUntagged(v.entityId, v.spaceId))
    return { suggestionId }
  },
)

/**
 * Mark a pinned company one of the space's examples, or unmark it. A change
 * rebuilds the space's fingerprint after the commit.
 */
export const setPlacementExampleProgram = Effect.fn(
  'setPlacementExampleProgram',
)(function* (v: PlacementVerdict & { isExample: boolean }) {
  yield* readIfNotes(v.actorId, [v.entityId])
  const result = yield* inTx((tx) =>
    setPlacementExample(tx, {
      entityId: v.entityId,
      spaceId: v.spaceId,
      isExample: v.isExample,
    }),
  )
  if (result.changed) yield* enqueueSpaceFingerprintsProgram([v.spaceId])
  return result
})

/** The sentence a caller shows for a verdict that did not land. */
export function placementMessage(failure: unknown): string {
  if (isFilingRefusal(failure)) return failure.message
  if (failure instanceof Error && failure.message !== '') return failure.message
  return 'Could not save the filing'
}
