import { Effect } from 'effect'
import { db } from '@spaces/db'
import { emitDomainEvent } from '#/lib/events/emit'
import { readIfNotes } from '#/lib/notes/filing'
import { serverQuery } from '#/lib/server/query'
import { restampUntagged, tagByHand, untagByHand } from './tag'
import type { HandFiling } from './tag'

/**
 * The `tagIntoSpace` / `untagFromSpace` server fns' work: a person files a
 * record or a note into a space, or out of one.
 * - A note the member may not read is refused before any write, with the
 *   record filing's `NoteNotFound`, so a private note's id is no key to it.
 * - Outside the server-fn module so tests call the programs without a request.
 */

export const tagIntoSpaceProgram = Effect.fn('tagIntoSpaceProgram')(function* (
  filing: HandFiling,
) {
  yield* readIfNotes(filing.actorId, [filing.entityId])
  const { emit } = yield* serverQuery(
    () => db.transaction((tx) => tagByHand(tx, filing)),
    'saveSpace',
  )
  yield* Effect.promise(() => emitDomainEvent(emit))
  return { ok: true }
})

export const untagFromSpaceProgram = Effect.fn('untagFromSpaceProgram')(
  function* (filing: HandFiling) {
    yield* readIfNotes(filing.actorId, [filing.entityId])
    yield* serverQuery(
      () => db.transaction((tx) => untagByHand(tx, filing)),
      'saveSpace',
    )
    yield* Effect.promise(() =>
      restampUntagged(filing.entityId, filing.spaceId),
    )
    return { ok: true }
  },
)
