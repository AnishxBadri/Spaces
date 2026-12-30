import { eq, sql } from 'drizzle-orm'
import type { db } from '@spaces/db'
import { placementCheck } from '@spaces/db/schema'
import type { placementOutcome } from '@spaces/db/schema'

/**
 * The last placement decision per company: what it found and the two hashes
 * it was asked under. The filing chain reads it before asking again and
 * writes it in the transaction that writes the placements, so a check never
 * claims a placement that rolled back.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<typeof db, 'select'>

export type PlacementOutcome = (typeof placementOutcome.enumValues)[number]

export type PlacementCheck = {
  outcome: PlacementOutcome
  /** Null when there was nothing of the company to read. */
  materialHash: string | null
  criteriaHash: string | null
}

/** The company's last check, or null before its first. */
export async function readPlacementCheck(
  reader: Reader,
  entityId: string,
): Promise<(PlacementCheck & { checkedAt: Date }) | null> {
  const row = (
    await reader
      .select({
        outcome: placementCheck.outcome,
        materialHash: placementCheck.materialHash,
        criteriaHash: placementCheck.criteriaHash,
        checkedAt: placementCheck.checkedAt,
      })
      .from(placementCheck)
      .where(eq(placementCheck.entityId, entityId))
  ).at(0)
  return row ?? null
}

/** Whether a check was asked under exactly these hashes. */
export const checkMatches = (
  last: PlacementCheck | null,
  now: Pick<PlacementCheck, 'materialHash' | 'criteriaHash'>,
): boolean =>
  last !== null &&
  last.materialHash === now.materialHash &&
  last.criteriaHash === now.criteriaHash

/**
 * Whether the company's check was made from a read later than `at` (an ISO
 * instant by the database's clock). Holds the company's placement lock until `tx` ends, so
 * two runs writing one company's placements queue rather than interleave.
 */
export async function checkedSince(
  tx: Tx,
  entityId: string,
  at: string,
): Promise<boolean> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`placement_check:${entityId}`}, 0))`,
  )
  const row = (
    await tx
      .select({
        newer: sql<boolean>`${placementCheck.checkedAt} > ${at}::timestamptz`,
      })
      .from(placementCheck)
      .where(eq(placementCheck.entityId, entityId))
  ).at(0)
  return row?.newer === true
}

/**
 * Records the company's check, replacing the one before. `readAt` is when
 * the run read what it decided on, and becomes the check's day, so a later
 * writer can tell an older read from a newer one (`checkedSince`).
 */
export async function recordPlacementCheck(
  tx: Tx,
  entityId: string,
  check: PlacementCheck,
  readAt: string,
): Promise<void> {
  const checkedAt = sql`${readAt}::timestamptz`
  await tx
    .insert(placementCheck)
    .values({ entityId, ...check, checkedAt })
    .onConflictDoUpdate({
      target: placementCheck.entityId,
      set: { ...check, checkedAt },
    })
}
