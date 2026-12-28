import { Effect, Schema } from 'effect'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { duplicateCandidate, entity, entityAlias } from '@spaces/db/schema'
import type { DuplicateReason } from '@spaces/db/schema/entities'
import { MERGEABLE } from './merge'
import type { Executor } from './resolve'

/**
 * The fuzzy-name lane of dedupe: who is a duplicate of whom, and the pg_trgm
 * sweep that proposes it. The one copy of the similarity SQL lives here.
 * 1. Scope is the object, not the kind: every custom record is kind
 *    `custom`, so a kind scope would offer a Fund as a duplicate of a Vendor.
 * 2. Only pairs the merge executor takes: the sweep reads `MERGEABLE`, so the
 *    inbox never shows a pair whose Merge button throws (deals hold name
 *    aliases once renamed).
 */

/**
 * Pinned by measurement: the sweep's test asserts the pg_trgm score of both fixture pairs with `select similarity(...)`, so the two
 * sides of this number — 0.71 suggests, 0.40 does not — are proven rather
 * than asserted in a comment.
 */
export const SIMILARITY_THRESHOLD = 0.5

/** One sweep proposes at most this many pairs; the rest is the nightly job. */
const MAX_SUGGESTIONS = 10

export class SweepFailed extends Schema.TaggedError<SweepFailed>()(
  'SweepFailed',
  { cause: Schema.Defect() },
) {}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new SweepFailed({ cause }),
  })

/**
 * Follow a merge redirect. Chains are flattened at merge time → one hop.
 *
 * `on` is the executor: `db` by default, a caller's
 * transaction when the redirect has to be read against writes that
 * transaction has not committed yet.
 */
export async function canonicalId(
  id: string,
  on: Executor = db,
): Promise<string> {
  const row = (
    await on
      .select({ mergedIntoId: entity.mergedIntoId })
      .from(entity)
      .where(eq(entity.id, id))
  ).at(0)
  return row?.mergedIntoId ?? id
}

/**
 * Ordered pair + upsert-ignore: dismissed stays dismissed forever.
 *
 * Both sides are read again under a key-share lock, which waits behind a
 * merge's row lock, and a side merged meanwhile is followed to its survivor
 * before the pair is written in the same transaction. A pair read from a
 * plain select could otherwise land on a record merged a moment later: an
 * open question in Review whose Merge button can only refuse.
 */
export async function suggestDuplicate(
  a: string,
  b: string,
  score: number,
  reason: DuplicateReason,
  on: Pick<typeof db, 'transaction'> = db,
): Promise<void> {
  await on.transaction(async (tx) => {
    // A pair already asked, in either state, is the whole answer, and it
    // takes no lock: a merge in flight carries that row to its survivor.
    const [first, second] = a < b ? [a, b] : [b, a]
    const asked = await tx
      .select({ id: duplicateCandidate.id })
      .from(duplicateCandidate)
      .where(
        and(
          eq(duplicateCandidate.entityA, first),
          eq(duplicateCandidate.entityB, second),
        ),
      )
      .limit(1)
    if (asked.length > 0) return
    let ids = [a, b]
    let settled = false
    // Redirects are flat, so one hop settles a side; the bound covers a
    // survivor merged on in the meantime, and an unsettled pair is skipped
    // rather than written stale.
    for (let hop = 0; hop < 3 && !settled; hop++) {
      const rows = await tx
        .select({ id: entity.id, mergedIntoId: entity.mergedIntoId })
        .from(entity)
        .where(inArray(entity.id, ids))
        .orderBy(entity.id)
        .for('key share')
      const next = ids.map(
        (id) => rows.find((r) => r.id === id)?.mergedIntoId ?? id,
      )
      settled = next.every((id, i) => id === ids[i])
      ids = next
    }
    const [x, y] = ids
    if (!settled || x === y) return
    const [entityA, entityB] = x < y ? [x, y] : [y, x]
    await tx
      .insert(duplicateCandidate)
      .values({ entityA, entityB, score, reason })
      .onConflictDoNothing()
  })
}

/**
 * The records in `scope` holding a name alias whose pg_trgm similarity to
 * `nameNorm` is at least `threshold`: one row per record at its best alias's
 * score, best first (ties by id, so the same input gives the same rows), at
 * most `MAX_SUGGESTIONS`. Reads only; the one copy of the similarity SQL.
 */
export function similarNames(
  nameNorm: string,
  scope: SQL,
  options: { readonly excludeId: string | null; readonly threshold: number },
): Promise<Array<{ otherId: string; score: number }>> {
  const best = sql<number>`max(similarity(${entityAlias.valueNorm}, ${nameNorm}))`
  return db
    .select({ otherId: entityAlias.entityId, score: best })
    .from(entityAlias)
    .innerJoin(entity, eq(entity.id, entityAlias.entityId))
    .where(
      and(
        eq(entityAlias.kind, 'name'),
        options.excludeId === null
          ? undefined
          : ne(entityAlias.entityId, options.excludeId),
        sql`${entityAlias.valueNorm} % ${nameNorm}`,
        sql`similarity(${entityAlias.valueNorm}, ${nameNorm}) >= ${options.threshold}`,
        scope,
      ),
    )
    .groupBy(entityAlias.entityId)
    .orderBy(desc(best), asc(entityAlias.entityId))
    .limit(MAX_SUGGESTIONS)
}

export const sweepNameSimilarityEffect = Effect.fn('sweepNameSimilarity')(
  function* (
    entityId: string,
    nameNorm: string,
  ): Effect.fn.Return<{ suggested: number }, SweepFailed> {
    if (!nameNorm) return { suggested: 0 }

    const self = yield* query(() =>
      db
        .select({ kind: entity.kind, objectId: entity.objectId })
        .from(entity)
        .where(eq(entity.id, entityId))
        .then((rows) => rows.at(0)),
    )
    if (!self) return { suggested: 0 }
    // Rule 2. A `deal`, `space`, `note`, `document` or `term` gets no
    // suggestion because the merge executor refuses it, and a suggestion the
    // user cannot act on is worse than none.
    if (!MERGEABLE.has(self.kind)) return { suggested: 0 }

    // Rule 1. `object_id` is null only for the research kinds, which the
    // MERGEABLE gate already sent home; the kind branch covers a row written
    // without its object, so the scope is total. Two rows of one object share
    // a kind, so the gate above settles both ends of the pair.
    const scope =
      self.objectId === null
        ? eq(entity.kind, self.kind)
        : eq(entity.objectId, self.objectId)

    const matches = yield* query(() =>
      similarNames(nameNorm, scope, {
        excludeId: entityId,
        threshold: SIMILARITY_THRESHOLD,
      }),
    )

    let suggested = 0
    for (const m of matches) {
      const other = yield* query(() => canonicalId(m.otherId))
      if (other === entityId) continue
      yield* query(() =>
        suggestDuplicate(entityId, other, m.score, {
          name_similarity: nameNorm,
        }),
      )
      suggested++
    }
    return { suggested }
  },
)

/**
 * Promise seam for `resolveEntity`, which is Promise-shaped. New Effect code composes `sweepNameSimilarityEffect` instead.
 */
export const sweepNameSimilarity = (
  entityId: string,
  nameNorm: string,
): Promise<{ suggested: number }> =>
  Effect.runPromise(sweepNameSimilarityEffect(entityId, nameNorm))
