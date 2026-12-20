import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
import type { db as Database } from '@spaces/db'
import { standingLine } from '@spaces/db/schema'

/**
 * The one read of a live standing line, as a scalar subquery a reader drops
 * into its own select: `criteria: liveCriteria(space.entityId)`. Each rides
 * the partial unique index on its kind, so it costs one index probe per row.
 */

/** A space's live criteria text, or null when it has none. */
export const liveCriteria = (spaceId: SQLWrapper): SQL<string | null> =>
  sql<string | null>`(select ${standingLine.text} from ${standingLine}
    where ${standingLine.kind} = 'criteria'
      and ${standingLine.spaceId} = ${spaceId}
      and ${standingLine.endedAt} is null)`

/** A term's live definition text, or '' when it has none. */
export const liveDefinition = (termId: SQLWrapper): SQL<string> =>
  sql<string>`coalesce((select ${standingLine.text} from ${standingLine}
    where ${standingLine.kind} = 'definition'
      and ${standingLine.termId} = ${termId}
      and ${standingLine.endedAt} is null), '')`

/**
 * The ordered path reads: every live line of a kind a record's spaces hold.
 * The caller hands its `db` so this module stays a set of query shapes; it
 * orders the rows by their nearness to the record.
 */

type Db = Pick<typeof Database, 'select'>

/** The live criteria line of each of these spaces, by space then id. */
export const liveCriteriaOn = (db: Db, spaceIds: ReadonlyArray<string>) =>
  db
    .select({
      id: standingLine.id,
      spaceId: standingLine.spaceId,
      text: standingLine.text,
      createdAt: standingLine.createdAt,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'criteria'),
        inArray(standingLine.spaceId, [...spaceIds]),
        isNull(standingLine.endedAt),
      ),
    )
    .orderBy(asc(standingLine.spaceId), asc(standingLine.id))

/**
 * The live guidance one reader may read: their own lines, those on these
 * spaces, and the fund's. Another member's personal line is never selected.
 * By creation, then id.
 */
export const liveGuidanceFor = (
  db: Db,
  readerId: string,
  spaceIds: ReadonlyArray<string>,
) =>
  db
    .select({
      id: standingLine.id,
      spaceId: standingLine.spaceId,
      userId: standingLine.userId,
      text: standingLine.text,
      createdAt: standingLine.createdAt,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'guidance'),
        isNull(standingLine.endedAt),
        or(
          eq(standingLine.userId, readerId),
          and(isNull(standingLine.userId), isNull(standingLine.spaceId)),
          spaceIds.length === 0
            ? undefined
            : inArray(standingLine.spaceId, [...spaceIds]),
        ),
      ),
    )
    .orderBy(asc(standingLine.createdAt), asc(standingLine.id))
