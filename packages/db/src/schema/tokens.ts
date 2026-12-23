import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { user } from './auth'

/**
 * Per-user API tokens — the one credential store for the MCP server and the
 * `/api/v1` door. Per-user because canRead is per user; not OAuth, not a
 * better-auth plugin.
 * - The plaintext never lands here: `token_hash` is its sha256; `prefix` is
 *   kept so the settings ledger can say which token a row is.
 * - Revoke sets `revoked_at`; nothing deletes a row.
 * - `scopes` is a subset of the pinned scope list. `'{}'` still opens MCP,
 *   and at the door only the procedures that need no scope (`session.me`).
 * - `read_only` is chosen at mint and never changed: over MCP the token
 *   neither lists nor calls a tool that writes or proposes.
 */
export const apiToken = pgTable(
  'api_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    readOnly: boolean('read_only').notNull().default(false),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [index('api_token_user_idx').on(t.userId)],
)

/** How an MCP call ended; `limited` counts toward neither limit. */
export const mcpCallOutcome = pgEnum('mcp_call_outcome', [
  'answered',
  'refused',
  'failed',
  'limited',
])

/** What an MCP call wrote, when it wrote anything. */
export const mcpWriteKind = pgEnum('mcp_write_kind', [
  'task',
  'note',
  'proposal',
])

export type McpWriteKind = (typeof mcpWriteKind.enumValues)[number]
export type McpCallOutcome = (typeof mcpCallOutcome.enumValues)[number]

/**
 * One row per `tools/call` a token makes, kept 90 days.
 * - Never the call's input or its answer: what an assistant did and to
 *   which records, without the words.
 * - `touches` are entity ids with no foreign key: the log is history, and a
 *   merged record is resolved through `merged_into_id` when it is read, so a
 *   merge never repoints a row.
 * - The per-token limits count these rows: calls in the last minute, and
 *   rows with a `wrote_kind` in the last 24 hours.
 */
export const mcpCall = pgTable(
  'mcp_call',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenId: uuid('token_id')
      .notNull()
      .references(() => apiToken.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tool: text('tool').notNull(),
    touches: uuid('touches')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    outcome: mcpCallOutcome('outcome').notNull(),
    wroteKind: mcpWriteKind('wrote_kind'),
    wroteId: uuid('wrote_id'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    durationMs: integer('duration_ms').notNull(),
  },
  (t) => [
    index('mcp_call_token_at_idx').on(t.tokenId, t.at),
    index('mcp_call_at_idx').on(t.at),
    check(
      'mcp_call_wrote_pair',
      sql`(${t.wroteKind} is null) = (${t.wroteId} is null)`,
    ),
  ],
)
