import { Effect } from 'effect'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, space } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { stampedSensitive } from '@spaces/core/writes/ai/stamp-sensitivity'
import { fileByPerson, unfileByPerson } from '@spaces/core/writes/filings/write'
import type { DomainEvent } from '@spaces/sdk'
import type { Tx } from '@spaces/core/writes/attributes/values'
import { spacesQuery } from './query'

/**
 * A person tags a record into a space, through the filing writer's
 * `fileByPerson`. Callers: `tagByHand`, the `space_tag` accept branch in
 * `acceptProgram` (with the model's confidence) and the discovery-card
 * accepts (`fileDiscovered`).
 * - The row is the person's pin: a model never tags; the accepter does.
 * - A record already in the space keeps its row (`(entity_id, space_id)` is
 *   the primary key) and the answer is `tagged: false`; an app placement
 *   there becomes the person's pin.
 * - A new tag writes its `filed` event to the outbox and hands it back; the
 *   caller drains the outbox after the commit. It also raises the record's chunks to `sensitive` in the caller's
 *   transaction when the space or an ancestor is sensitive.
 * - Outside the server-fn module so the accept path can call it without a
 *   request, and nothing here reaches the client bundle.
 */

export type TagIntoSpaceInput = {
  entityId: string
  spaceId: string
  /** The model's confidence for an accepted proposal; null for a person's own. */
  confidence: number | null
  createdBy: string
  /** False: the `filed` starts no auto-enrich (an import's filings). */
  autoEnrich?: false
}

/**
 * Whether the tag was new, and the `filed` it wrote to the outbox (null for
 * a kind no event names, or no new tag).
 */
export type SpaceTagged = {
  readonly tagged: boolean
  readonly emit: DomainEvent | null
}

export const insertSpaceTagProgram = Effect.fn('insertSpaceTagProgram')(
  function* (tx: Tx, input: TagIntoSpaceInput) {
    const { outcome, emit } = yield* spacesQuery(() => fileByPerson(tx, input))
    const tagged: SpaceTagged = { tagged: outcome === 'new', emit }
    return tagged
  },
)

/** `insertSpaceTagProgram` for a caller that is not Effect. */
export async function insertSpaceTag(
  tx: Tx,
  input: TagIntoSpaceInput,
): Promise<SpaceTagged> {
  return Effect.runPromise(insertSpaceTagProgram(tx, input))
}

/**
 * Whether `spaceId` is a live space — a row in `space` whose entity has not
 * been merged away. The accept branch asks before tagging, because a
 * proposed space may have been merged since.
 */
export const isLiveSpaceProgram = Effect.fn('isLiveSpaceProgram')(function* (
  reader: Tx | typeof db,
  spaceId: string,
) {
  const row = (yield* spacesQuery(() =>
    reader
      .select({ id: space.entityId })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(eq(space.entityId, spaceId), isNull(entity.mergedIntoId))),
  )).at(0)
  return row !== undefined
})

/** `isLiveSpaceProgram` for a caller that is not Effect. */
export async function isLiveSpace(
  reader: Tx | typeof db,
  spaceId: string,
): Promise<boolean> {
  return Effect.runPromise(isLiveSpaceProgram(reader, spaceId))
}

/** A filing a person changes by hand: who, which record, which space. */
export type HandFiling = {
  entityId: string
  spaceId: string
  actorId: string
  /** False: the `filed` starts no auto-enrich (an import's filings). */
  autoEnrich?: false
}

/**
 * A person tags a record into a space: the filing through `insertSpaceTag`
 * and its `space.tagged` history line, in the caller's transaction. The
 * caller drains the outbox after the commit.
 * - A record already in the space is a no-op: no filing, no history line.
 */
export async function tagByHand(tx: Tx, f: HandFiling): Promise<SpaceTagged> {
  const tagged = await insertSpaceTag(tx, {
    entityId: f.entityId,
    spaceId: f.spaceId,
    confidence: null,
    createdBy: f.actorId,
    ...(f.autoEnrich === false ? { autoEnrich: f.autoEnrich } : {}),
  })
  if (!tagged.tagged) return tagged
  await tx.insert(activity).values({
    actorId: f.actorId,
    verb: 'space.tagged',
    subjectEntityId: f.entityId,
    objectEntityId: f.spaceId,
  })
  return tagged
}

/**
 * A person untags a record from a space: the filing goes and a
 * `space.untagged` history line says so, in the caller's transaction. The
 * one untag writer: a hand removal, a move, an import undo and an accepted
 * removal proposal (`suggestionId`, kept on the history line) all reach the
 * filing through here.
 * - A record not filed in the space is a no-op: no history line, so a
 *   repeated untag never records a removal that did not happen.
 * - The caller runs `restampUntagged` after the commit.
 */
export const untagByHandProgram = Effect.fn('untagByHandProgram')(function* (
  tx: Tx,
  f: HandFiling & { suggestionId?: string },
) {
  const removed = yield* spacesQuery(() =>
    unfileByPerson(tx, { entityId: f.entityId, spaceId: f.spaceId }),
  )
  if (!removed) return
  yield* spacesQuery(() =>
    tx.insert(activity).values({
      actorId: f.actorId,
      verb: 'space.untagged',
      subjectEntityId: f.entityId,
      objectEntityId: f.spaceId,
      ...(f.suggestionId === undefined
        ? {}
        : { meta: { suggestionId: f.suggestionId } }),
    }),
  )
})

/** `untagByHandProgram` for a caller that is not Effect. */
export async function untagByHand(
  tx: Tx,
  f: HandFiling & { suggestionId?: string },
): Promise<void> {
  return Effect.runPromise(untagByHandProgram(tx, f))
}

/**
 * The lowering half of an untag, after the commit and never inside it:
 * another space may still hold the record sensitive, so it is a job.
 */
export const restampUntaggedProgram = Effect.fn('restampUntaggedProgram')(
  function* (entityId: string, spaceId: string) {
    const ids = yield* Effect.promise(() =>
      stampedSensitive(db, { kind: 'filed', entityId, spaceId }),
    )
    const { enqueueRestamp } = yield* Effect.promise(
      () => import('../ai/enqueue-restamp'),
    )
    // Never fails, like every enqueue.
    yield* Effect.promise(() => enqueueRestamp(ids))
  },
)

/** `restampUntaggedProgram` for a caller that is not Effect. */
export async function restampUntagged(
  entityId: string,
  spaceId: string,
): Promise<void> {
  return Effect.runPromise(restampUntaggedProgram(entityId, spaceId))
}
