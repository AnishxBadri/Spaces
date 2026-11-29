import { Effect } from 'effect'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, link } from '@spaces/db/schema'

/**
 * Whose interactions a record reads: its own, and on a deal its company's
 * and its contacts'. A thread reaches a deal by derivation, never by an edge
 * written at arrival, so a company carrying two deals shows every thread on
 * both; the deal's own edges still count, the one explicit pin.
 */
export const interactionHolders = Effect.fn('interactionHolders')(function* (
  recordId: string,
) {
  const derived = yield* Effect.tryPromise(() =>
    db
      .select({ id: link.toEntityId })
      .from(link)
      .innerJoin(entity, eq(entity.id, link.fromEntityId))
      .where(
        and(
          eq(link.fromEntityId, recordId),
          eq(entity.kind, 'deal'),
          eq(link.relation, 'references'),
          inArray(link.attrSlug, ['company', 'people']),
        ),
      ),
  )
  return [...new Set([recordId, ...derived.map((r) => r.id)])]
})
