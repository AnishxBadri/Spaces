import { sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'
import { space } from '@spaces/db/schema'

/**
 * A space is live when neither it nor any ancestor is archived — an archived
 * space takes its subtree out of the tree and the picker.
 * - Filings stay: readers of a record's spaces keep the row and dim it.
 * - `liveSpaceAt` asks it of another reference to `space`, such as an alias.
 */
export const liveSpaceAt = (path: SQLWrapper) => sql`not exists (
  select 1 from space arch
  where arch.path @> ${path} and arch.archived_at is not null
)`

export const liveSpaceSql = liveSpaceAt(space.path)
