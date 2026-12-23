import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { suggestion } from '@spaces/db/schema'

/**
 * An offered memory for one person exists only for that person: every
 * queue, count and filter over `suggestion` that another member can see
 * selects through this, so the row is never read for them, an admin
 * included. A null viewer is nobody, and sees no personal offer.
 */
export const visibleToViewer = (viewer: string | null): SQL =>
  viewer === null
    ? sql`not (${suggestion.kind} = 'guidance_line' and ${suggestion.payload} #>> '{for,kind}' = 'person')`
    : sql`not (${suggestion.kind} = 'guidance_line' and ${suggestion.payload} #>> '{for,kind}' = 'person' and (${suggestion.payload} #>> '{for,userId}') is distinct from ${viewer})`
