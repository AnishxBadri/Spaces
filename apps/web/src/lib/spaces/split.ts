import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entitySpace, space } from '@spaces/db/schema'
import type { DomainEvent } from '@spaces/sdk'
import { activity } from '@spaces/db/schema/activity'
import { isFilingRefusal, moveFiling } from '@spaces/core/writes/filings/write'
import type { FilingRefusal } from '@spaces/core/writes/filings/write'
import { enqueueSpaceFingerprintsProgram } from './fingerprint'

/**
 * Split by hand: Move here moves each chosen company's filing from a space
 * into one of that space's subspaces, through the filing writer's
 * `moveFiling`: the moved row is the mover's pin, with its strength, reason
 * and example mark kept. Filings never move on their own; this is the
 * explicit choice that moves them.
 * Outside the server-fn module so tests call the program directly.
 */

export class MoveHereFailed extends Schema.TaggedError<MoveHereFailed>()(
  'MoveHereFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.saveSpace
}

/** A refusal the selection bar shows as it is. */
export class MoveHereRefused extends Schema.TaggedError<MoveHereRefused>()(
  'MoveHereRefused',
  { message: Schema.String },
) {}

export type MoveHereInput = {
  fromSpaceId: string
  toSpaceId: string
  entityIds: ReadonlyArray<string>
}

/** What the server fn owes after the commit: the events and the restamps. */
export type MovedHere = {
  moved: Array<string>
  emits: Array<DomainEvent>
}

/** A filing refusal (a sixth example) stays typed; anything else is the area's line. */
const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause): FilingRefusal | MoveHereFailed =>
      isFilingRefusal(cause) ? cause : new MoveHereFailed({ cause }),
  })

const refuse = (message: string) => new MoveHereRefused({ message })

/**
 * One move per company, in one transaction, with the untag and tag history
 * lines a hand untag and tag write.
 * - The target must be a direct subspace of the source.
 * - Only the source's own filings move; one filed through a subspace is
 *   already in a child, and the whole move refuses rather than half-run.
 * - No note read gate, unlike a hand filing: moving a space's contents is
 *   structural, a private note follows its space, and the mover gets back
 *   ids and a count, never a note's name or text.
 */
export const moveHereProgram = Effect.fn('moveHereProgram')(function* (
  actorId: string,
  input: MoveHereInput,
): Effect.fn.Return<
  MovedHere,
  MoveHereRefused | MoveHereFailed | FilingRefusal
> {
  const ids = [...new Set(input.entityIds)]
  if (ids.length === 0) return yield* refuse('Nothing is selected')
  const target = (yield* query(() =>
    db
      .select({ parentId: space.parentId })
      .from(space)
      .where(eq(space.entityId, input.toSpaceId)),
  )).at(0)
  if (target?.parentId !== input.fromSpaceId)
    return yield* refuse('Move here goes into a subspace of this space')
  const direct = yield* query(() =>
    db
      .select({
        entityId: entitySpace.entityId,
        isExample: entitySpace.isExample,
      })
      .from(entitySpace)
      .where(
        and(
          eq(entitySpace.spaceId, input.fromSpaceId),
          inArray(entitySpace.entityId, ids),
        ),
      ),
  )
  if (direct.length !== ids.length)
    return yield* refuse('Only companies filed here directly can move')
  const emits = yield* query(() =>
    db.transaction(async (tx) => {
      const owed: Array<DomainEvent> = []
      for (const entityId of ids) {
        const { moved, fresh, emit } = await moveFiling(tx, {
          entityId,
          fromSpaceId: input.fromSpaceId,
          toSpaceId: input.toSpaceId,
          actorId,
        })
        if (!moved) continue
        await tx.insert(activity).values([
          {
            actorId,
            verb: 'space.untagged',
            subjectEntityId: entityId,
            objectEntityId: input.fromSpaceId,
          },
          ...(!fresh
            ? []
            : [
                {
                  actorId,
                  verb: 'space.tagged',
                  subjectEntityId: entityId,
                  objectEntityId: input.toSpaceId,
                },
              ]),
        ])
        if (emit !== null) owed.push(emit)
      }
      return owed
    }),
  )
  // An example moved is one cleared here and set there: both fingerprints
  // are rebuilt.
  if (direct.some((d) => d.isExample))
    yield* enqueueSpaceFingerprintsProgram([input.fromSpaceId, input.toSpaceId])
  return { moved: ids, emits }
})

/** The sentence a failed move shows. */
export function moveHereMessage(failure: unknown): string {
  return failure instanceof MoveHereRefused || isFilingRefusal(failure)
    ? failure.message
    : 'Could not move the companies'
}
