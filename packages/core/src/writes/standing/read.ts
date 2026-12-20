import { sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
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
