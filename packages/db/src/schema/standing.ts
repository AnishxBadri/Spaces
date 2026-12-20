import { sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import {
  check,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { user } from './auth'
import { space, term } from './kinds'
import { suggestion } from './suggestions'

/**
 * What the fund has said once: a space's criteria, a term's definition, or a
 * guidance line on the fund, a space or a person.
 */
export const standingLineKind = pgEnum('standing_line_kind', [
  'criteria',
  'definition',
  'guidance',
])

/**
 * A dated line that is superseded, never edited. `text` is never updated: a
 * change inserts a row whose `supersedes_id` names the old one and stamps the
 * old row's `ended_at`/`ended_by` in the same transaction; a clear only stamps.
 * A line is live while `ended_at` is null.
 * - The standing-line writer in core is the only code that inserts or updates
 *   here; a fence test holds it.
 */
export const standingLine = pgTable(
  'standing_line',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: standingLineKind('kind').notNull(),
    spaceId: uuid('space_id').references(() => space.entityId),
    termId: uuid('term_id').references(() => term.entityId),
    /** A person's own guidance; read only in that person's questions. */
    userId: text('user_id').references(() => user.id),
    text: text('text').notNull(),
    /** Null for a line the migration carried over from the old columns. */
    createdBy: text('created_by').references(() => user.id),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** The proposal a person accepted to write this line, if one did. */
    suggestionId: uuid('suggestion_id').references(() => suggestion.id),
    supersedesId: uuid('supersedes_id')
      .unique('standing_line_supersedes_unique')
      .references((): AnyPgColumn => standingLine.id),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedBy: text('ended_by').references(() => user.id),
  },
  (t) => [
    check('standing_line_text_present', sql`btrim(${t.text}) <> ''`),
    check(
      'standing_line_address',
      sql`CASE ${t.kind}
        WHEN 'criteria' THEN ${t.spaceId} IS NOT NULL AND ${t.termId} IS NULL AND ${t.userId} IS NULL
        WHEN 'definition' THEN ${t.termId} IS NOT NULL AND ${t.spaceId} IS NULL AND ${t.userId} IS NULL
        ELSE ${t.termId} IS NULL AND (${t.spaceId} IS NULL OR ${t.userId} IS NULL)
      END`,
    ),
    // One live criteria line per space and one live definition per term; the
    // readers' lookups ride the same two indexes.
    uniqueIndex('standing_line_live_criteria_unique')
      .on(t.spaceId)
      .where(sql`${t.kind} = 'criteria' AND ${t.endedAt} IS NULL`),
    uniqueIndex('standing_line_live_definition_unique')
      .on(t.termId)
      .where(sql`${t.kind} = 'definition' AND ${t.endedAt} IS NULL`),
    // A line's history, newest first, and the delete executor's cascade.
    index('standing_line_space_idx').on(t.spaceId, t.createdAt),
    index('standing_line_term_idx').on(t.termId, t.createdAt),
  ],
)
