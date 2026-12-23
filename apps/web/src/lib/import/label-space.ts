import { Effect } from 'effect'
import { db } from '@spaces/db'
import { activity } from '@spaces/db/schema/activity'
import { createSpaceRowProgram } from '#/lib/server/shared'
import { ImportFailed, ImportRefused } from './stage'
import { pickImportSpaceLabelProgram, spaceLabelOf } from './mapping'
import type { ImportFailure } from './stage'

/**
 * `Create space…` in the label panel: an ordinary space, made by the person
 * at once rather than at commit, at the top of the tree, and picked for the
 * label. It stays if the batch is abandoned. Kept apart from the mapping
 * module, which the worker's commit reaches, because the space write lives
 * with the server fns.
 */

export type CreateLabelSpaceInput = {
  batchId: string
  column: number
  label: string
  /** The label, or what the person changed it to. */
  name: string
  userId: string
}

export const createImportLabelSpaceProgram = Effect.fn(
  'createImportLabelSpaceProgram',
)(function* (
  input: CreateLabelSpaceInput,
): Effect.fn.Return<{ spaceId: string }, ImportFailure> {
  const name = input.name.trim()
  if (name === '')
    return yield* new ImportRefused({ reason: 'Name the space first' })
  // The label is checked before the space exists, so a refusal makes none.
  yield* spaceLabelOf(input)
  const spaceId = yield* createSpaceRowProgram(name, null, input.userId).pipe(
    Effect.mapError((cause) => new ImportFailed({ cause })),
  )
  yield* Effect.tryPromise({
    try: () =>
      db.insert(activity).values({
        actorId: input.userId,
        verb: 'space.created',
        subjectEntityId: spaceId,
      }),
    catch: (cause) => new ImportFailed({ cause }),
  })
  yield* pickImportSpaceLabelProgram({
    batchId: input.batchId,
    column: input.column,
    label: input.label,
    spaceId,
  })
  return { spaceId }
})
