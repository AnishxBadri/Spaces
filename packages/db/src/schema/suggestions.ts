import { sql } from 'drizzle-orm'
import {
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { actorType } from './actors'
import { aiRun } from './ai'
import { entity } from './entities'
import { user } from './auth'
import type { Json } from '../json'

/**
 * The AI layer's only mutating verb, as a row. A provider, agent or plugin
 * never writes a value: it proposes one here, and a person accepting it
 * writes — through the one write paths, with the accepter as actor and this
 * row as provenance (`attribute_event.suggestion_id`).
 * - `proposeWith` is the only insert; `acceptProgram` and `rejectProgram`
 *   close rows.
 */

/**
 * What the payload proposes. Kinds with no accept path are named up front so
 * the queue's vocabulary needs no migration per lane; accept refuses them by
 * name.
 */
export const suggestionKind = pgEnum('suggestion_kind', [
  'attribute_patch',
  'note',
  'ledger_event',
  'identity',
  'document_kind',
  // A space the record may belong in — accepting files the record there as
  // the accepter's pin, through the filing writer. Rejected, it is also how
  // a `Wrong` on a placement is kept.
  'space_tag',
  // An action item — from a recorder or from Ask. Accepting writes one task
  // through the task writer, by the accepter.
  'task',
  // A company a space's watch found that nobody holds: accepting resolves
  // it, files it in the space and fires `entity.created`. No record yet, so
  // the row's `entity_id` is null.
  'add_record',
  // A company held elsewhere that a watch found for this space: accepting
  // files it here.
  'file_record',
  // A newer version of a document already on the record: accepting writes
  // `link(supersedes)` newer → older through the one supersedes writer.
  // Never written without that accept.
  'supersedes',
  // A storage-source document whose Drive folder now resolves to another
  // record: accepting moves its filing edge from one to the other, by the
  // accepter. Never a silent re-file.
  'refile_document',
  // A space a record may no longer belong in: accepting removes the filing.
  'space_untag',
  // A guidance line for the fund, a space or a person: accepting writes it
  // through the standing-line writer. The fund's and a person's have no
  // record, so `entity_id` is null.
  'guidance_line',
  // A space the map is missing, drafted from companies that fit nowhere.
  // On no record. Only an admin accepts it: the space, its criteria line
  // and the companies pinned, in one transaction.
  'space_propose',
  // A split of a crowded space into a child. No accept path yet: accept
  // refuses it by name.
  'space_split',
])

export const suggestionStatus = pgEnum('suggestion_status', [
  'open',
  'accepted',
  'rejected',
])

export const suggestion = pgTable(
  'suggestion',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * The record the proposal is about. Null only for a kind with no record
     * yet (`add_record`, whose space is `payload.spaceId`) or none at all (a
     * `guidance_line` for the fund or a person, a `space_propose` or
     * `space_split`, whose subject is a space).
     */
    entityId: uuid('entity_id').references(() => entity.id),
    kind: suggestionKind('kind').notNull(),
    /**
     * Per kind. `attribute_patch`: the `Proposal` of
     * `@spaces/core/ai/schema` — `{[slug]: {value, refs, confidence}}` —
     * validated at propose *and* again at accept, because the registry may
     * have moved in between.
     */
    payload: jsonb('payload').$type<Json>().notNull(),
    rationale: text('rationale'),
    /**
     * ContextItem refs — the union of the payload's per-field refs. `text[]`
     * here while `attribute_event.refs` is jsonb: that column says why.
     */
    refs: text('refs')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * The `ai_run` that produced this — the inbox's "produced by this run".
     * Null for a suggestion no run made.
     */
    runId: uuid('run_id').references(() => aiRun.id),
    proposedByType: actorType('proposed_by_type').notNull(),
    /**
     * Who proposed it, by `proposed_by_type`: a user id for `'user'`; null for
     * `'system'`; for `'integration'`, an `integration` id (plugin port) or an
     * `api_token` id (MCP client) — the inbox joins `api_token` to tell them
     * apart. No FK: it holds ids from three tables, and the proposer is
     * provenance the write path never trusts — `attribute_event` records
     * the accepter.
     */
    proposedById: text('proposed_by_id'),
    status: suggestionStatus('status').notNull().default('open'),
    decidedBy: text('decided_by').references(() => user.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('suggestion_entity_status_idx').on(t.entityId, t.status),
    index('suggestion_run_idx').on(t.runId),
    /**
     * One open proposal per (record, slugs, values) from an integration, so a
     * plugin re-run is a no-op insert (`ON CONFLICT DO NOTHING` in
     * `proposeWith`), not a read-then-write race.
     * - Keyed on slugs + md5 of values, never refs or confidence (a re-run
     *   changes those). jsonb is canonical, so the arrays come out in one order.
     * - Partial: `attribute_patch`, open, `'integration'` only — AI lanes'
     *   rows are unaffected, and a decided row never blocks a fresh proposal.
     * - Every function here is IMMUTABLE, which an index expression requires.
     */
    uniqueIndex('suggestion_open_integration_unique')
      .on(
        t.entityId,
        sql`jsonb_path_query_array(${t.payload}, '$.keyvalue().key')`,
        sql`md5(jsonb_path_query_array(${t.payload}, '$.*.value')::text)`,
      )
      .where(
        sql`${t.status} = 'open' AND ${t.kind} = 'attribute_patch' AND ${t.proposedByType} = 'integration'`,
      ),
    /**
     * One open discovery card per (space, domain): a later find appends its
     * evidence to the open card instead of proposing again.
     * - `suggestion_is_discovery` is an IMMUTABLE SQL function from migration
     *   0072, never an enum comparison: an index predicate may not name an
     *   enum value added earlier in the same transaction (55P04) and may not
     *   cast the enum (42P17), and a fresh database migrates in one transaction.
     */
    uniqueIndex('suggestion_open_discovery_unique')
      .on(sql`(${t.payload} ->> 'spaceId')`, sql`(${t.payload} ->> 'domain')`)
      .where(sql`${t.status} = 'open' AND suggestion_is_discovery(${t.kind})`),
    // A record kind always names its record. `suggestion_entity_optional`
    // is IMMUTABLE for the reason `suggestion_is_discovery` is, and separate
    // from it so the discovery index keeps its meaning.
    check(
      'suggestion_entity_present',
      sql`${t.entityId} IS NOT NULL OR suggestion_entity_optional(${t.kind})`,
    ),
    // Decided ⇔ someone decided it, when. An open row carries neither.
    check(
      'suggestion_decision_invariant',
      sql`(${t.status} = 'open') = (${t.decidedAt} IS NULL) AND (${t.status} = 'open') = (${t.decidedBy} IS NULL)`,
    ),
  ],
)
