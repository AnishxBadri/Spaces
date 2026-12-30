import { Effect, Schema } from 'effect'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { chunk, entity, entitySpace, space } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { raiseSensitivity, stampedSensitive } from '../ai/stamp-sensitivity'
import type { StampScope } from '../ai/stamp-sensitivity'
import { setSpaceCriteriaLine } from '../standing/write'
import { spaceSource } from '../ai/chunk-sources'
import type { EmbedSource } from '../ai/chunk-sources'

/**
 * Space writes: archive, restore, move and criteria. Rename is
 * `renameRecordProgram` on the space entity.
 * - The ltree path is the only derived structure; every reader computes from
 *   it, so a move rewrites paths and nothing else but the sensitivity cache.
 * - Filings (`entity_space`) are never touched here.
 * - A space's fingerprint (its `space` chunks) follows: archive deletes it in
 *   the archive's transaction; restore, move and a criteria change hand back
 *   `reembed`, which the caller queues after the commit.
 */

export class SpaceNotFound extends Schema.TaggedError<SpaceNotFound>()(
  'SpaceNotFound',
  { id: Schema.String, message: Schema.String },
) {}

/** Refused: a seeded root still holds unarchived children. */
export class SeededRootHasChildren extends Schema.TaggedError<SeededRootHasChildren>()(
  'SeededRootHasChildren',
  { id: Schema.String, children: Schema.Number, message: Schema.String },
) {}

/** Refused: the target is the space itself or one of its descendants. */
export class MoveUnderSelf extends Schema.TaggedError<MoveUnderSelf>()(
  'MoveUnderSelf',
  { id: Schema.String, targetId: Schema.String, message: Schema.String },
) {}

/** Refused: a sibling under the target already holds the slug. */
export class SpaceSlugCollision extends Schema.TaggedError<SpaceSlugCollision>()(
  'SpaceSlugCollision',
  {
    slug: Schema.String,
    siblingId: Schema.String,
    siblingName: Schema.String,
    message: Schema.String,
  },
) {}

export class SpaceWriteFailed extends Schema.TaggedError<SpaceWriteFailed>()(
  'SpaceWriteFailed',
  { cause: Schema.Defect() },
) {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new SpaceWriteFailed({ cause }),
  })

const selectSpace = (on: Tx | typeof db, id: string) =>
  on
    .select({
      id: space.entityId,
      name: entity.canonicalName,
      path: space.path,
      slug: space.slug,
      parentId: space.parentId,
      isSeeded: space.isSeeded,
      archivedAt: space.archivedAt,
    })
    .from(space)
    .innerJoin(entity, eq(entity.id, space.entityId))
    .where(eq(space.entityId, id))
    .then((rows) => rows.at(0))

const readSpace = (id: string) => query(() => selectSpace(db, id))

/** One space's archive instant, compared in SQL so no precision is lost. */
const archivedAtOf = (id: string) =>
  sql`(select a.archived_at from space a where a.entity_id = ${id}::uuid)`

const notFound = (id: string) =>
  new SpaceNotFound({ id, message: 'Space not found' })

export type ArchiveResult = { archivedAt: string; spaces: number }

/**
 * Archive a space and every live descendant in one statement, stamping one
 * instant on all of them. A descendant archived earlier keeps its own.
 * - Refused on a seeded root while it holds unarchived children.
 * - Archiving an archived space answers its existing instant, writes nothing.
 */
export const archiveSpaceProgram = Effect.fn('archiveSpaceProgram')(function* (
  actorId: string,
  id: string,
): Effect.fn.Return<
  ArchiveResult,
  SpaceNotFound | SeededRootHasChildren | SpaceWriteFailed
> {
  const head = yield* readSpace(id)
  if (!head) return yield* notFound(id)
  if (head.archivedAt) {
    return { archivedAt: head.archivedAt.toISOString(), spaces: 0 }
  }
  const archived = yield* query(() =>
    db.transaction(async (tx) => {
      // The subtree is found by path, so the path is read under the tree
      // lock: a move between this read and the update would leave it
      // naming another place.
      await lockSpaceTree(tx)
      const live = await selectSpace(tx, id)
      if (!live) return null
      if (live.archivedAt) return { archivedAt: live.archivedAt, spaces: 0 }
      // Counted under the lock, so a child moved or created in meanwhile
      // is counted rather than archived with the root.
      if (live.isSeeded && live.parentId === null) {
        const children = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(space)
          .where(and(eq(space.parentId, id), isNull(space.archivedAt)))
          .then((rows) => rows.at(0)?.n ?? 0)
        if (children > 0) return { seededChildren: children, name: live.name }
      }
      const rows = await tx
        .update(space)
        .set({ archivedAt: sql`date_trunc('milliseconds', now())` })
        .where(
          and(
            sql`${space.path} <@ ${live.path}::ltree`,
            isNull(space.archivedAt),
          ),
        )
        .returning({ id: space.entityId, archivedAt: space.archivedAt })
      const at = rows.at(0)?.archivedAt
      if (!at) return null
      // An archived space has no fingerprint, so no shortlist can name it.
      await tx.delete(chunk).where(
        and(
          eq(chunk.sourceKind, 'space'),
          inArray(
            chunk.entityId,
            rows.map((r) => r.id),
          ),
        ),
      )
      await tx.insert(activity).values({
        actorId,
        verb: 'space.archived',
        subjectEntityId: id,
        meta: { spaces: rows.length },
      })
      return { archivedAt: at, spaces: rows.length }
    }),
  )
  if (!archived) return yield* notFound(id)
  if ('seededChildren' in archived) {
    const { seededChildren: children, name } = archived
    return yield* new SeededRootHasChildren({
      id,
      children,
      message: `${name} is a seeded root with ${children} live subspace${children === 1 ? '' : 's'}; archive those first`,
    })
  }
  return {
    archivedAt: archived.archivedAt.toISOString(),
    spaces: archived.spaces,
  }
})

/**
 * Restore a space and the descendants archived with it: exactly the rows in
 * its subtree carrying its instant. A descendant archived on its own, earlier,
 * stays archived.
 */
export const restoreSpaceProgram = Effect.fn('restoreSpaceProgram')(function* (
  actorId: string,
  id: string,
): Effect.fn.Return<
  { spaces: number; reembed: Array<EmbedSource> },
  SpaceNotFound | SpaceWriteFailed
> {
  const head = yield* readSpace(id)
  if (!head) return yield* notFound(id)
  if (!head.archivedAt) return { spaces: 0, reembed: [] }
  const restored = yield* query(() =>
    db.transaction(async (tx) => {
      // As archive: the path is read under the tree lock.
      await lockSpaceTree(tx)
      const live = await selectSpace(tx, id)
      if (!live) return null
      if (!live.archivedAt) return []
      const rows = await tx
        .update(space)
        .set({ archivedAt: null })
        .where(
          and(
            sql`${space.path} <@ ${live.path}::ltree`,
            eq(space.archivedAt, archivedAtOf(id)),
          ),
        )
        .returning({ id: space.entityId })
      await tx.insert(activity).values({
        actorId,
        verb: 'space.restored',
        subjectEntityId: id,
        meta: { spaces: rows.length },
      })
      return rows.map((r) => r.id)
    }),
  )
  if (restored === null) return yield* notFound(id)
  return { spaces: restored.length, reembed: restored.map(spaceSource) }
})

/** What one archive holds: the spaces stamped with its instant, their filings. */
export const archiveCountsProgram = Effect.fn('archiveCountsProgram')(
  function* (id: string, path: string) {
    return yield* query(() =>
      db
        .select({
          spaces: sql<number>`count(distinct ${space.entityId})::int`,
          filings: sql<number>`count(${entitySpace.entityId})::int`,
        })
        .from(space)
        .leftJoin(entitySpace, eq(entitySpace.spaceId, space.entityId))
        .where(
          and(
            sql`${space.path} <@ ${path}::ltree`,
            eq(space.archivedAt, archivedAtOf(id)),
          ),
        )
        .then((rows) => rows.at(0) ?? { spaces: 0, filings: 0 }),
    )
  },
)

/** The advisory-lock key every move and every create holds for its transaction. */
const TREE_LOCK = 'space-tree'

/**
 * Hold the space-tree lock until `tx` ends. A writer that reads a path and
 * writes one derived from it takes this first, so no move can rewrite the
 * path between the read and the commit.
 */
export async function lockSpaceTree(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${TREE_LOCK}))`)
}

export type MoveSpaceInput = {
  id: string
  /** The new parent; null moves the space to the root. */
  parentId: string | null
}

export type MoveResult = {
  moved: boolean
  from: string
  to: string
  /** Entities whose chunks a lowering must restamp, after the commit. */
  restamp: Array<string>
  /** The moved subtree's fingerprints, each path changed, to queue after the commit. */
  reembed: Array<EmbedSource>
}

/** True when the space or one of its ancestors is flagged sensitive. */
const chainSensitive = (tx: Tx, path: string) =>
  tx
    .select({ n: sql<number>`count(*)::int` })
    .from(space)
    .innerJoin(entity, eq(entity.id, space.entityId))
    .where(
      and(sql`${space.path} @> ${path}::ltree`, eq(entity.sensitive, true)),
    )
    .then((rows) => (rows.at(0)?.n ?? 0) > 0)

/**
 * Move a space under a new parent, or to the root: one UPDATE rewrites the
 * subtree's paths and the space's `parent_id`, one activity row names both
 * paths.
 * - Refused under itself or a descendant, and on a slug a sibling under the
 *   target already holds — never a silent rename.
 * - Sensitivity: the raise runs in the transaction; a move out from under a
 *   sensitive ancestor hands back the entities to restamp.
 * - An archived space may move and stays archived.
 */
export const moveSpaceProgram = Effect.fn('moveSpaceProgram')(function* (
  actorId: string,
  input: MoveSpaceInput,
): Effect.fn.Return<
  MoveResult,
  SpaceNotFound | MoveUnderSelf | SpaceSlugCollision | SpaceWriteFailed
> {
  // Two moves checked against the same snapshot could each pass the
  // under-itself check and together close a cycle; the tree-wide lock makes
  // every move read the tree the previous one committed.
  return yield* Effect.tryPromise({
    try: () => db.transaction((tx) => moveLocked(tx, actorId, input)),
    catch: (cause) =>
      cause instanceof SpaceNotFound ||
      cause instanceof MoveUnderSelf ||
      cause instanceof SpaceSlugCollision
        ? cause
        : new SpaceWriteFailed({ cause }),
  })
})

/** The move itself, under the space-tree lock; a refusal is thrown tagged. */
async function moveLocked(
  tx: Tx,
  actorId: string,
  input: MoveSpaceInput,
): Promise<MoveResult> {
  await lockSpaceTree(tx)
  const head = await selectSpace(tx, input.id)
  if (!head) throw notFound(input.id)
  const target = input.parentId ? await selectSpace(tx, input.parentId) : null
  if (input.parentId && !target) throw notFound(input.parentId)

  if (
    target &&
    (target.path === head.path || target.path.startsWith(`${head.path}.`))
  ) {
    throw new MoveUnderSelf({
      id: head.id,
      targetId: target.id,
      message: `${head.name} cannot move under ${target.id === head.id ? 'itself' : `its own subspace ${target.name}`}`,
    })
  }
  if ((target?.id ?? null) === head.parentId) {
    return {
      moved: false,
      from: head.path,
      to: head.path,
      restamp: [],
      reembed: [],
    }
  }

  const sibling = (
    await tx
      .select({ id: space.entityId, name: entity.canonicalName })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(
        and(
          target ? eq(space.parentId, target.id) : isNull(space.parentId),
          eq(space.slug, head.slug),
        ),
      )
  ).at(0)
  if (sibling) {
    throw new SpaceSlugCollision({
      slug: head.slug,
      siblingId: sibling.id,
      siblingName: sibling.name,
      message: `${target ? target.name : 'The root'} already holds ${sibling.name}`,
    })
  }

  const parentPath = head.path.split('.').slice(0, -1).join('.')
  const wasSensitive = parentPath ? await chainSensitive(tx, parentPath) : false
  const to = target ? `${target.path}.${head.slug}` : head.slug
  // The subtree below the moved space keeps its tail; only the prefix changes.
  const keep = sql`subpath(${space.path}, nlevel(${head.path}::ltree) - 1)`
  const subtree = await tx
    .update(space)
    .set({
      path: target ? sql`${target.path}::ltree || ${keep}` : keep,
      parentId: sql`case when ${space.entityId} = ${head.id}::uuid then ${target?.id ?? null}::uuid else ${space.parentId} end`,
    })
    .where(sql`${space.path} <@ ${head.path}::ltree`)
    .returning({ id: space.entityId })
  await tx.insert(activity).values({
    actorId,
    verb: 'space.moved',
    subjectEntityId: head.id,
    objectEntityId: target?.id ?? null,
    meta: { from: head.path, to },
  })
  const scope: StampScope = { kind: 'moved', spaceId: head.id }
  await raiseSensitivity(tx, scope)
  const restamp = wasSensitive ? await stampedSensitive(tx, scope) : []
  return {
    moved: true,
    from: head.path,
    to,
    restamp,
    reembed: subtree.map((r) => spaceSource(r.id)),
  }
}

/**
 * Set or clear what belongs in a space, through the standing-line writer: a
 * change supersedes the live criteria line, a blank ends it. One
 * `space.criteria_changed` activity line per save that changes it, which
 * Today's team feed reads.
 * - An unchanged value writes nothing and answers `changed: false`.
 * - A change hands back the space's fingerprint, and no other, as `reembed`.
 */
export const setSpaceCriteriaProgram = Effect.fn('setSpaceCriteriaProgram')(
  function* (
    actorId: string,
    input: { id: string; criteria: string },
  ): Effect.fn.Return<
    { criteria: string | null; changed: boolean; reembed: Array<EmbedSource> },
    SpaceNotFound | SpaceWriteFailed
  > {
    const saved = yield* query(() =>
      db.transaction(async (tx) => {
        const change = await setSpaceCriteriaLine(
          tx,
          actorId,
          input.id,
          input.criteria,
        )
        if (change === null) return null
        if (change.changed) {
          await tx.insert(activity).values({
            actorId,
            verb: 'space.criteria_changed',
            subjectEntityId: input.id,
            meta: { from: change.from, to: change.to },
          })
        }
        return { criteria: change.to, changed: change.changed }
      }),
    )
    if (saved === null) return yield* notFound(input.id)
    return {
      ...saved,
      reembed: saved.changed ? [spaceSource(input.id)] : [],
    }
  },
)

/**
 * What a refused space write tells the person. A refusal carries its own
 * sentence; anything else is a plain failure.
 */
export function spaceWriteMessage(failure: unknown): string {
  if (
    failure instanceof SpaceNotFound ||
    failure instanceof SeededRootHasChildren ||
    failure instanceof MoveUnderSelf ||
    failure instanceof SpaceSlugCollision
  ) {
    return failure.message
  }
  return 'Could not change the space'
}
