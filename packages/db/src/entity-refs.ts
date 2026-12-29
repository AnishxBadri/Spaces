import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'
import {
  activity,
  aiRun,
  attributeEvent,
  chunk,
  documentRevision,
  duplicateCandidate,
  emailVisibility,
  enrichmentRecord,
  entity,
  entityAlias,
  entitySpace,
  feedSpace,
  holding,
  importRow,
  interaction,
  interactionDocument,
  interactionEntity,
  interactionNote,
  interactionStat,
  investment,
  jobRun,
  link,
  mandate,
  mergeEvent,
  noteStar,
  placementCheck,
  round,
  roundCoInvestor,
  signal,
  space,
  spaceWatch,
  spaceWatchDismissal,
  standingLine,
  storageBinding,
  suggestion,
  task,
  taskEntity,
  term,
} from './schema'

/**
 * The one list of columns that point at an entity.
 *
 * - Three consumers iterate every entry: the merge executor (repoint loser →
 *   winner), the context assembler ("everything about this record") and
 *   `deleteEntityProgram`. A column missing here is one they silently miss.
 * - The ENTITY_REFS test diffs this against drizzle's foreign-key metadata: a
 *   column that references `entity.id` (or a side table's entity_id) without
 *   an entry here fails CI, and so does a uuid column with no FK that is
 *   neither a `noFk` entry nor allowlisted in the test as not an entity id.
 * - Membership: every FK column whose target is `entity.id` or a side table's
 *   primary key, except a side table's own single-column PK (that row *is*
 *   the entity). Composite-PK edge columns such as entity_space.entity_id are
 *   references and belong here.
 * - Each entry answers all three consumers explicitly. `context: null` is a
 *   decision, not an omission — it means "this column is never AI-visible" —
 *   and `del` is the same kind of declaration for deletion.
 */

// ---------- merge ----------

export type MergeStrategy =
  /** Plain `update set col = winner where col = loser`. */
  | { kind: 'repoint' }
  /**
   * Same, but the row collides with a unique index on (col, ...uniqueWith)
   * when the winner already has the pair — drop the loser's row then.
   */
  | { kind: 'repoint-or-drop'; uniqueWith: ReadonlyArray<PgColumn> }
  /** Hand-written section in `mergeEntities`; named so the two stay findable. */
  | { kind: 'custom'; handler: string }
  /** Never repointed; `why` is the invariant that makes that safe. */
  | { kind: 'none'; why: string }

// ---------- delete ----------

/**
 * What `deleteEntityProgram` does with the rows on this column when the
 * entity they point at is deleted.
 *
 * - Every entry gives one: a column with no `del` is a row the executor would
 *   walk past and leave dangling, or trip over as a foreign-key violation.
 * - `block` is not a fallback for "undecided": its `reason` is what the caller
 *   is told, so it reads as a sentence about the data, not about the code.
 */
export type DeleteStrategy =
  /** Delete the dependent row — it is only about the entity. */
  | { kind: 'cascade' }
  /** Refuse the whole delete; `reason` is shown to the caller. */
  | { kind: 'block'; reason: string }
  /** Null the column and keep the row, which means something without it. */
  | { kind: 'orphan'; why: string }
  /**
   * Nothing to do: no row can point here when the entity dies, and `why` is
   * the invariant that makes that true. Lets a genuinely unreachable column
   * say so instead of pretending to cascade.
   */
  | { kind: 'none'; why: string }

// ---------- context ----------

/**
 * The two parts of the context contract that ENTITY_REFS itself speaks. Declared here because every entry's `context` is
 * typed against them and packages/db imports nothing internal; core's context
 * types re-export them beside `ContextEdge` and `ContextItem`.
 */

/**
 * ContextItem kinds. `interaction` and `task` are citation targets, not
 * entities.
 *
 * - A chunk is the retrieval grain, not the citation grain: a note chunk
 *   renders as `note` (ref `note:<id>`), a close_reason chunk as `attribute`
 *   (the attribute's ref).
 * - `doc_chunk` means a `doc:<id>#<idx>` ref only; the ranker's per-document
 *   cap (`docOfRef`) reads it so.
 * - `criteria` and `guidance` are standing lines (`line:<id>`) read from the
 *   spaces on a record's paths; like `mandate` and `glossary`, they stand.
 */
export type ContextKind =
  | 'attribute'
  | 'note'
  | 'memo'
  | 'doc_chunk'
  | 'event'
  | 'interaction'
  | 'task'
  | 'mandate'
  | 'glossary'
  | 'criteria'
  | 'guidance'

/** Hop distance from the seed record; `standing` = curated source, unranked. */
export type ContextHop = 0 | 1 | 2 | 'standing'

export type ContextRole =
  /** Rows on this column become ContextItems of `kind`. */
  | { role: 'item'; kind: ContextKind; hop: ContextHop }
  /** Rows on this column are edges the walk follows to other entities. */
  | { role: 'traverse'; hop: 1 }

export type EntityRef = {
  /** Snapshot label + human key: `<table>.<role>`. Matches merge_event.snapshot. */
  key: string
  table: PgTable
  column: PgColumn
  /**
   * Set when the column has no declared FK (entity.merged_into_id,
   * space.parent_id). The FK diff cannot discover it; the test instead
   * requires every FK-less uuid column to be a `noFk` entry or allowlisted.
   */
  noFk?: true
  merge: MergeStrategy
  del: DeleteStrategy
  context: ContextRole | null
}

// `entity.sensitive` has no entry and needs none: a boolean on the entity row
// that references nothing.
export const ENTITY_REFS: ReadonlyArray<EntityRef> = [
  // --- identity ----------------------------------------------------------
  {
    key: 'entity_alias.entity',
    table: entityAlias,
    column: entityAlias.entityId,
    merge: { kind: 'custom', handler: 'aliases' }, // move; drop exact dupes
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'attribute', hop: 0 },
  },
  {
    key: 'entity.merged_into',
    table: entity,
    column: entity.mergedIntoId,
    noFk: true,
    merge: { kind: 'custom', handler: 'redirect' }, // set + flatten chains
    del: {
      kind: 'block',
      reason:
        'losers would redirect at nothing; deleting an entity with losers is a deliberate later action (owner, 2026-09-19)',
    },
    context: null, // resolved before the walk starts
  },

  // --- edges -------------------------------------------------------------
  {
    key: 'link.from',
    table: link,
    column: link.fromEntityId,
    merge: { kind: 'custom', handler: 'links' }, // both ends + values rewrite
    del: { kind: 'cascade' },
    context: { role: 'traverse', hop: 1 },
  },
  {
    key: 'link.to',
    table: link,
    column: link.toEntityId,
    merge: { kind: 'custom', handler: 'links' },
    del: { kind: 'cascade' },
    context: { role: 'traverse', hop: 1 },
  },
  {
    key: 'entity_space.entity',
    table: entitySpace,
    column: entitySpace.entityId,
    merge: { kind: 'repoint-or-drop', uniqueWith: [entitySpace.spaceId] },
    del: { kind: 'cascade' },
    context: { role: 'traverse', hop: 1 }, // → space → ancestor memos (hop 2)
  },
  {
    key: 'entity_space.space',
    table: entitySpace,
    column: entitySpace.spaceId,
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: { kind: 'cascade' },
    context: { role: 'traverse', hop: 1 }, // space scope → members
  },
  {
    // The pinned example a placement resembles: it follows the survivor, so
    // the reason names the record the example now is.
    key: 'entity_space.reason_example',
    table: entitySpace,
    column: entitySpace.reasonExampleId,
    merge: { kind: 'repoint' },
    del: {
      kind: 'orphan',
      why: 'the filing stands on its criteria line; the example was only part of its reason',
    },
    context: null, // the filing edge itself is what the walk follows
  },
  {
    // The last placement decision for a company, one per record.
    key: 'placement_check.entity',
    table: placementCheck,
    column: placementCheck.entityId,
    // The loser's check moves to a survivor that has none; a survivor with
    // its own keeps it. Either way the merged material no longer matches the
    // stored hash, so the decision is asked again.
    merge: { kind: 'repoint-or-drop', uniqueWith: [] },
    del: { kind: 'cascade' }, // a decision about a deleted record is moot
    context: null, // host state for placement, never AI-visible
  },

  // --- history + sourced facts -------------------------------------------
  {
    key: 'attribute_event.entity',
    table: attributeEvent,
    column: attributeEvent.entityId,
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'event', hop: 0 },
  },
  {
    key: 'suggestion.entity',
    table: suggestion,
    column: suggestion.entityId,
    // Open ones follow the record so the queue keeps them; decided ones
    // follow too, beside the attribute_events that cite them.
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' }, // a proposal about a deleted record is moot
    // A suggestion is not yet true, and never enters a prompt:
    // once accepted, the attribute_event it wrote is what the walk sees.
    context: null,
  },
  {
    key: 'signal.entity',
    table: signal,
    column: signal.entityId,
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'event', hop: 0 },
  },
  {
    key: 'enrichment_record.entity',
    table: enrichmentRecord,
    column: enrichmentRecord.entityId,
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'event', hop: 0 },
  },
  {
    key: 'activity.subject',
    table: activity,
    column: activity.subjectEntityId,
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' },
    context: null, // attribute_event is the finer-grained record
  },
  {
    key: 'activity.object',
    table: activity,
    column: activity.objectEntityId,
    merge: { kind: 'repoint' },
    del: { kind: 'cascade' },
    context: null,
  },

  // --- non-entities that point at records --------------------------------
  {
    key: 'interaction_entity.entity',
    table: interactionEntity,
    column: interactionEntity.entityId,
    merge: {
      kind: 'repoint-or-drop',
      uniqueWith: [interactionEntity.interactionId],
    },
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'interaction', hop: 1 },
  },
  {
    key: 'interaction.note',
    table: interaction,
    column: interaction.noteId,
    merge: { kind: 'none', why: 'note kind is not mergeable' },
    del: {
      kind: 'orphan',
      why: 'the meeting outlives its write-up: kind, occurred_at and the attendee edges are the event, and the note is prose someone may delete without unhappening the call (SPA-123)',
    },
    // The write-up is already reached through its own `tagged_in` edges to
    // every attendee, which is how it lands under "Filed here"; an item entry
    // here would walk the same note a second time and double-count it.
    context: null,
  },
  {
    // An owner's emails with this record, opened to the workspace.
    key: 'email_visibility.entity',
    table: emailVisibility,
    column: emailVisibility.entityId,
    // The pair is the primary key: an owner who opened both records keeps
    // the winner's row and the loser's is dropped.
    merge: {
      kind: 'repoint-or-drop',
      uniqueWith: [emailVisibility.userId],
    },
    del: { kind: 'cascade' }, // a widening of nothing widens nothing
    context: null, // read-policy state, never AI-visible
  },
  {
    // A followed document's prior bytes: history of the row, not an edge.
    key: 'document_revision.document',
    table: documentRevision,
    column: documentRevision.documentId,
    merge: { kind: 'none', why: 'document kind is not mergeable' },
    del: { kind: 'cascade' }, // the history goes with the document
    context: null,
  },
  {
    // An interaction's artifact: attachment, transcript, recording link.
    key: 'interaction_document.document',
    table: interactionDocument,
    column: interactionDocument.documentId,
    // The pair is the primary key: an interaction already holding the
    // winner keeps its row and the loser's is dropped.
    merge: {
      kind: 'repoint-or-drop',
      uniqueWith: [interactionDocument.interactionId],
    },
    del: { kind: 'cascade' }, // the interaction outlives its artifact
    // The document reached through the interaction's participants.
    context: { role: 'item', kind: 'doc_chunk', hop: 1 },
  },
  {
    // A meeting's note beyond its write-up: a recorder's, or typed notes.
    key: 'interaction_note.note',
    table: interactionNote,
    column: interactionNote.noteId,
    // Notes are not mergeable, so a repoint never meets a collision; the
    // pair key is still declared, as the artifact join does.
    merge: {
      kind: 'repoint-or-drop',
      uniqueWith: [interactionNote.interactionId],
    },
    del: { kind: 'cascade' }, // the meeting outlives its second note
    // The note reached through the interaction's participants.
    context: { role: 'item', kind: 'note', hop: 1 },
  },
  {
    key: 'interaction_stat.entity',
    table: interactionStat,
    column: interactionStat.entityId,
    // Derived: the loser's rows go and the winner's are recomputed from both
    // histories once the interaction edges have moved.
    merge: { kind: 'custom', handler: 'interaction_stats' },
    del: { kind: 'cascade' }, // a derived row about a deleted record
    context: null, // the interactions themselves are what the walk sees
  },
  {
    key: 'task_entity.entity',
    table: taskEntity,
    column: taskEntity.entityId,
    merge: { kind: 'repoint-or-drop', uniqueWith: [taskEntity.taskId] },
    del: { kind: 'cascade' },
    context: { role: 'item', kind: 'task', hop: 1 },
  },
  {
    // The write-up an action item was read from.
    key: 'task.source_note',
    table: task,
    column: task.sourceNoteId,
    merge: { kind: 'none', why: 'note kind is not mergeable' },
    del: {
      kind: 'orphan',
      why: 'a task is a promise with a day on it, not a quote from the note: it outlives the write-up it was read from, which only stops being offered',
    },
    // The task reaches the walk through its records; the write-up reaches
    // it through its own filing, so this edge would read the note twice.
    context: null,
  },

  // --- portfolio ledger --------------------------------------------------
  {
    key: 'holding.company',
    table: holding,
    column: holding.companyId,
    merge: { kind: 'custom', handler: 'holdings' }, // one per company: collapse
    del: {
      kind: 'block',
      reason:
        'the holding anchors investments, marks and distributions the registry cannot see, and portfolio history is append-only (D12)',
    },
    context: { role: 'item', kind: 'event', hop: 0 },
  },
  {
    key: 'round.company',
    table: round,
    column: round.companyId,
    merge: { kind: 'repoint' },
    del: {
      kind: 'block',
      reason:
        'a round anchors co-investor and investment rows the registry cannot see',
    },
    context: { role: 'item', kind: 'event', hop: 0 },
  },
  {
    key: 'round_co_investor.investor',
    table: roundCoInvestor,
    column: roundCoInvestor.investorEntityId,
    merge: { kind: 'repoint-or-drop', uniqueWith: [roundCoInvestor.roundId] },
    del: { kind: 'cascade' },
    context: { role: 'traverse', hop: 1 }, // investor ↔ round ↔ company
  },
  {
    key: 'investment.deal',
    table: investment,
    column: investment.dealId,
    merge: { kind: 'repoint' }, // deals are not mergeable today; still correct
    del: {
      kind: 'orphan',
      why: 'deal_id is nullable and the check is ledger history: the investment outlives the deal it came from (D12)',
    },
    context: { role: 'item', kind: 'event', hop: 0 },
  },

  // --- research kinds (one step removed via a side-table PK) -------------
  {
    // A chunk points at a document, a note, or the record whose attribute was
    // chunked (a deal's `close_reason`). Records are mergeable, so rows follow.
    // - `custom`: the unique index on (entity_id, source_kind, source_key, idx)
    //   would collide on a plain repoint.
    // - The values rule (winner keeps, loser fills a gap), per source: a source
    //   the winner already has chunks for drops the loser's; any other moves.
    key: 'chunk.entity',
    table: chunk,
    column: chunk.entityId,
    merge: { kind: 'custom', handler: 'chunks' },
    del: { kind: 'cascade' },
    // One kind per column: a document's chunks are `doc_chunk` items one hop
    // out (record → filed document → chunk). Note and attribute chunks render
    // as their source's own kind — see ContextKind.
    context: { role: 'item', kind: 'doc_chunk', hop: 1 },
  },
  {
    key: 'mandate.note',
    table: mandate,
    column: mandate.noteEntityId,
    merge: { kind: 'none', why: 'note kind is not mergeable' },
    del: {
      kind: 'block',
      reason:
        'mandate.note is the fund’s standing strategy prose; the mandate would point at nothing (owner, 2026-09-19)',
    },
    context: { role: 'item', kind: 'mandate', hop: 'standing' },
  },
  {
    key: 'term.space',
    table: term,
    column: term.spaceId,
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: {
      kind: 'block',
      reason:
        'a scoped term nulled to global would assert its definition in every other space — the collision the scoping exists to prevent',
    },
    context: { role: 'item', kind: 'glossary', hop: 'standing' },
  },

  // --- standing lines ----------------------------------------------------
  {
    key: 'standing_line.space',
    table: standingLine,
    column: standingLine.spaceId,
    // A space merge, if one is added, must carry the loser's lines — its
    // criteria history and its guidance — and leave one live criteria line.
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: { kind: 'cascade' }, // what a space said means nothing once it is gone
    // A record reads the criteria and guidance of the spaces on its paths.
    context: { role: 'item', kind: 'criteria', hop: 'standing' },
  },
  {
    key: 'standing_line.term',
    table: standingLine,
    column: standingLine.termId,
    merge: { kind: 'none', why: 'term kind is not mergeable' },
    del: { kind: 'cascade' }, // a deleted term takes its definitions with it
    context: { role: 'item', kind: 'glossary', hop: 'standing' },
  },

  // --- note stars --------------------------------------------------------
  {
    key: 'note_star.note',
    table: noteStar,
    column: noteStar.noteId,
    // A member's mark, as a widened email is: were notes ever merged, a
    // member who starred both keeps one star on the survivor.
    merge: { kind: 'repoint-or-drop', uniqueWith: [noteStar.userId] },
    del: { kind: 'cascade' }, // a star on nothing marks nothing
    context: null, // the reader's own bookmark, never AI-visible
  },

  // --- space watches -----------------------------------------------------
  {
    key: 'space_watch.space',
    table: spaceWatch,
    column: spaceWatch.spaceId,
    // A space merge, if one is added, must union the two spaces' watches.
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: { kind: 'cascade' }, // a lens on a deleted space looks at nothing
    context: null, // host state for the scheduler, never AI-visible
  },
  {
    key: 'space_watch_dismissal.space',
    table: spaceWatchDismissal,
    column: spaceWatchDismissal.spaceId,
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: { kind: 'cascade' }, // "not here" means nothing once here is gone
    context: null,
  },

  // --- the space tree ------------------------------------------------------
  {
    key: 'space.parent',
    table: space,
    column: space.parentId,
    noFk: true,
    // A space merge, if one is added, must move the loser's children under
    // the survivor and rewrite their paths with them.
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: {
      kind: 'block',
      reason:
        'its child spaces would point at a parent that is gone, and their paths would name a space that no longer exists',
    },
    // The context climb reads a record's ancestors from `path`, not this edge.
    context: null,
  },

  // --- feeds ---------------------------------------------------------------
  {
    key: 'feed_space.space',
    table: feedSpace,
    column: feedSpace.spaceId,
    // A space merge, if one is added, must union the two spaces' feeds.
    merge: { kind: 'none', why: 'space kind is not mergeable' },
    del: { kind: 'cascade' }, // the feed stays; only this tag goes
    context: null, // a reading list, never AI-visible
  },

  // --- storage bindings ---------------------------------------------------
  {
    key: 'storage_binding.target',
    table: storageBinding,
    column: storageBinding.targetEntityId,
    merge: { kind: 'repoint' }, // the folder now feeds the survivor
    // A folder bound to nothing is unbound; its documents keep their file
    // and lose only `binding_id` (the FK nulls it).
    del: { kind: 'cascade' },
    // Sync configuration, never AI-visible: the documents a binding files
    // reach the walk through their own filing edges.
    context: null,
  },

  // --- resolution bookkeeping --------------------------------------------
  {
    key: 'duplicate_candidate.a',
    table: duplicateCandidate,
    column: duplicateCandidate.entityA,
    merge: { kind: 'custom', handler: 'candidates' }, // drop + re-pair
    del: { kind: 'cascade' },
    context: null,
  },
  {
    key: 'duplicate_candidate.b',
    table: duplicateCandidate,
    column: duplicateCandidate.entityB,
    merge: { kind: 'custom', handler: 'candidates' },
    del: { kind: 'cascade' },
    context: null,
  },
  {
    key: 'merge_event.winner',
    table: mergeEvent,
    column: mergeEvent.winnerId,
    merge: { kind: 'none', why: 'audit log; ids are historical by design' },
    del: {
      kind: 'block',
      reason:
        'named in merge history; history is information (same principle as the ledger, D12)',
    },
    context: null,
  },
  {
    key: 'merge_event.loser',
    table: mergeEvent,
    column: mergeEvent.loserId,
    merge: { kind: 'none', why: 'audit log; ids are historical by design' },
    del: {
      kind: 'block',
      reason:
        'named in merge history; history is information (same principle as the ledger, D12)',
    },
    context: null,
  },

  // --- the attempt ledger -------------------------------------------------
  {
    key: 'job_run.entity',
    table: jobRun,
    column: jobRun.entityId,
    merge: { kind: 'repoint' }, // the runs were about the record, not the row
    context: null, // an attempt ledger is operator-facing, never AI-visible
    del: { kind: 'cascade' }, // a run about a deleted entity goes with it
  },

  // --- the AI run log -----------------------------------------------------
  {
    key: 'ai_run.entity',
    table: aiRun,
    column: aiRun.entityId,
    merge: { kind: 'repoint' }, // the run was about the record: follow the survivor
    del: {
      kind: 'orphan',
      why: 'a run is spend and provenance history: its ai_usage rows cite it and the tokens were paid whether or not the record survives',
    },
    context: null, // the run log is operator-facing, never AI-visible
  },

  // --- staged import -------------------------------------------------------
  {
    key: 'import_row.entity',
    table: importRow,
    column: importRow.entityId,
    merge: { kind: 'repoint' }, // the row wrote or matched the record: follow the survivor
    del: {
      kind: 'orphan',
      why: 'a staging row is the record of what an import did; it outlives the record it wrote, as the batch it belongs to does',
    },
    context: null, // a staging row is bookkeeping and never enters a prompt
  },
]
