import { Effect, Result, Schema } from 'effect'
import { and, eq, isNull, ne, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  entity,
  space,
  spaceWatchDismissal,
  suggestion,
} from '@spaces/db/schema'
import type { suggestionKind } from '@spaces/db/schema'
import type { Json } from '../../json'
import { proposalRefs, validateProposal } from '../../ai/schema'
import type { ProposalIssue } from '../../ai/schema'
import { readPayload } from '../../ai/decode'
import { identityPayloadSchema } from '../../ai/identity'
import { documentKindPayloadSchema } from '../../ai/document-kind'
import { notePayloadSchema } from '../../ai/note'
import { spaceTagPayloadSchema } from '../../ai/space-tag'
import { spaceUntagPayloadSchema } from '../../ai/space-untag'
import type { SpaceUntagPayload } from '../../ai/space-untag'
import { taskPayloadOf, taskPayloadSchema } from '../../ai/task'
import { supersedesPayloadSchema } from '../../ai/supersedes'
import type { SupersedesPayload } from '../../ai/supersedes'
import type { TaskPayload } from '../../ai/task'
import { decodeRefileDocumentPayload } from '../../documents/refile'
import { ledgerEventPayloadSchema } from '../../ai/ledger-event'
import type { LedgerEventPayload } from '../../ai/ledger-event'
import {
  guidanceLinePayloadOf,
  guidanceLinePayloadSchema,
} from '../../ai/guidance-line'
import type {
  GuidanceLineFor,
  GuidanceLinePayload,
} from '../../ai/guidance-line'
import { memoryLineById } from '../standing/read'
import { heldBack, spaceProposePayloadSchema } from '../../ai/space-propose'
import type { PriorProposal, SpaceProposePayload } from '../../ai/space-propose'
import type { RefileDocumentPayload } from '../../documents/refile'
import {
  MAX_EVIDENCE,
  MAX_WATCHES,
  addRecordPayloadSchema,
  evidenceOf,
  fileRecordPayloadSchema,
} from '../../ai/discovery'
import type { AddRecordPayload, FileRecordPayload } from '../../ai/discovery'
import { normalizeDomain } from '@spaces/sdk/identity'
import { toObjectKind } from '../../attributes/registry'
import type { AttributeDef } from '../../attributes/registry'
import { objectIdForKindAsync } from '../attributes/objects'
import {
  AttributeValidationError,
  EntityNotFound,
  getRegistryByObjectId,
} from '../attributes/values'
import type { Actor, Tx } from '../attributes/values'
import { captureObjectOfRun } from '../ai/capture-read'
import type { CaptureObject } from '../ai/capture-read'

/**
 * `proposeProgram` writes a `suggestion` row and nothing else, so a model, a
 * plugin or a prompt injection in a deck can at worst put noise in a queue.
 * - A row is born open: nothing takes a status, so no caller can propose a
 *   suggestion already accepted.
 * - An integration's identical open proposal is one row:
 *   `suggestion_open_integration_unique` plus `ON CONFLICT DO NOTHING` hands
 *   back the held row, decided by the database, not a read before the write.
 */

export type SuggestionKind = (typeof suggestionKind.enumValues)[number]

/** The two cards a space's watch hands back; proposed by `proposeDiscoveryWith`. */
export type DiscoveryKind = 'add_record' | 'file_record'

export const DISCOVERY_KINDS: ReadonlyArray<DiscoveryKind> = [
  'add_record',
  'file_record',
]

/** Every kind anchored on a record; proposed by `proposeWith`. */
export type RecordKind = Exclude<SuggestionKind, DiscoveryKind>

export const isDiscoveryKind = (kind: SuggestionKind): kind is DiscoveryKind =>
  kind === 'add_record' || kind === 'file_record'

export class SuggestionNotFound extends Schema.TaggedError<SuggestionNotFound>()(
  'SuggestionNotFound',
  { id: Schema.String },
) {}

/** Refused: already accepted or rejected — including by a racing accept. */
export class SuggestionNotOpen extends Schema.TaggedError<SuggestionNotOpen>()(
  'SuggestionNotOpen',
  { id: Schema.String, status: Schema.String },
) {}

/** Refused: this kind has no accept path yet (`guidance_line`). */
export class UnsupportedSuggestionKind extends Schema.TaggedError<UnsupportedSuggestionKind>()(
  'UnsupportedSuggestionKind',
  { id: Schema.String, kind: Schema.String },
) {}

/**
 * The payload does not hold against the record's registry — at propose, or
 * at accept after the registry moved. `message` is the validator's own
 * `slug: detail` lines, joined, so it reads on its own in a toast.
 */
export class SuggestionInvalid extends Schema.TaggedError<SuggestionInvalid>()(
  'SuggestionInvalid',
  {
    message: Schema.String,
    issues: Schema.Array(
      Schema.Struct({ slug: Schema.String, message: Schema.String }),
    ),
  },
) {}

export class SuggestionWriteFailed extends Schema.TaggedError<SuggestionWriteFailed>()(
  'SuggestionWriteFailed',
  { cause: Schema.Defect() },
) {}

export type SuggestionFailure =
  | SuggestionNotFound
  | SuggestionNotOpen
  | UnsupportedSuggestionKind
  | SuggestionInvalid
  | EntityNotFound
  | SuggestionWriteFailed

export const invalid = (issues: ReadonlyArray<ProposalIssue>) =>
  new SuggestionInvalid({
    message: issues.map((i) => i.message).join('; '),
    issues: issues.map((i) => ({ slug: i.slug, message: i.message })),
  })

/** Known refusals pass through; anything else is a write failure. */
export const asFailure = (cause: unknown): SuggestionFailure =>
  cause instanceof SuggestionNotFound ||
  cause instanceof SuggestionNotOpen ||
  cause instanceof UnsupportedSuggestionKind ||
  cause instanceof SuggestionInvalid ||
  cause instanceof EntityNotFound
    ? cause
    : cause instanceof AttributeValidationError
      ? invalid([{ slug: cause.slug, message: cause.message }])
      : new SuggestionWriteFailed({ cause })

export type Reader = Tx | typeof db

/**
 * The live registry of the object this record belongs to. The deck reader
 * compiles the same registry into its model schema, so the two never disagree.
 */
export async function registryFor(
  reader: Reader,
  entityId: string,
): Promise<Array<AttributeDef>> {
  const ent = (
    await reader
      .select({ kind: entity.kind, objectId: entity.objectId })
      .from(entity)
      .where(eq(entity.id, entityId))
  ).at(0)
  if (!ent) throw new EntityNotFound({ entityId, message: 'Record not found' })
  if (ent.objectId !== null) return getRegistryByObjectId(ent.objectId)
  const core = toObjectKind(ent.kind)
  if (core === null)
    throw new EntityNotFound({
      entityId,
      message: `No attribute registry for kind ${ent.kind}`,
    })
  return getRegistryByObjectId(await objectIdForKindAsync(core))
}

/**
 * What a patch on this entity is held to, and — for a captured page — the
 * object it was read against. A record is its own anchor and its
 * own registry. A document holds a patch only when a capture read wrote it:
 * its run names the object, and that object's live registry is the one the
 * model was handed, so propose and accept validate against what was read.
 */
export async function patchAnchor(
  reader: Reader,
  entityId: string,
  runId: string | null,
): Promise<{
  registry: Array<AttributeDef>
  page: CaptureObject | null
}> {
  const ent = (
    await reader
      .select({ kind: entity.kind })
      .from(entity)
      .where(eq(entity.id, entityId))
  ).at(0)
  if (ent?.kind !== 'document')
    return { registry: await registryFor(reader, entityId), page: null }
  const page = await captureObjectOfRun(reader, runId)
  if (page === null)
    throw new EntityNotFound({
      entityId,
      message: 'A document takes a field change only from a captured page read',
    })
  return { registry: await getRegistryByObjectId(page.id), page }
}

/** An identity payload, decoded — or the validator's refusal, by field. */
export function identityOf(payload: Json) {
  const parsed = readPayload(identityPayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'identity'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A document-kind payload, decoded — or the validator's refusal. */
export function documentKindOf(payload: Json) {
  const parsed = readPayload(documentKindPayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'document_kind'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A note payload, decoded — or the validator's refusal, by field. */
export function noteOf(payload: Json) {
  const parsed = readPayload(notePayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'note'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A space-tag payload, decoded — or the validator's refusal. */
export function spaceTagOf(payload: Json) {
  const parsed = readPayload(spaceTagPayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'space_tag'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A removal-from-a-space payload, decoded — or the validator's refusal. */
export function spaceUntagOf(payload: Json): SpaceUntagPayload {
  const parsed = readPayload(spaceUntagPayloadSchema, payload)
  if (parsed.success) {
    const { confidence, origin, ...rest } = parsed.data
    return {
      ...rest,
      ...(confidence === undefined ? {} : { confidence }),
      origin: { ...origin },
    }
  }
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'space_untag'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** An `add_record` payload, decoded — or the validator's refusal, by field. */
export function addRecordOf(payload: Json): AddRecordPayload {
  const parsed = readPayload(addRecordPayloadSchema, payload)
  if (parsed.success)
    return { ...parsed.data, evidence: evidenceOf(parsed.data.evidence) }
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'add_record'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A `file_record` payload, decoded — or the validator's refusal, by field. */
export function fileRecordOf(payload: Json): FileRecordPayload {
  const parsed = readPayload(fileRecordPayloadSchema, payload)
  if (parsed.success)
    return { ...parsed.data, evidence: evidenceOf(parsed.data.evidence) }
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'file_record'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A task payload, decoded — or the validator's refusal, by field. */
export function taskOf(payload: Json): TaskPayload {
  const parsed = readPayload(taskPayloadSchema, payload)
  if (parsed.success) return taskPayloadOf(parsed.data)
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'task'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A supersedes payload, decoded — or the validator's refusal, by field. */
export function supersedesOf(payload: Json): SupersedesPayload {
  const parsed = readPayload(supersedesPayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'supersedes'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A re-file payload, decoded — or the validator's refusal, by field. */
export function refileDocumentOf(payload: Json): RefileDocumentPayload {
  const parsed = decodeRefileDocumentPayload(payload)
  if (Result.isSuccess(parsed)) return parsed.success
  throw invalid(
    parsed.failure.map((i) => {
      const slug = i.path || 'refile_document'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A ledger-event payload, decoded — or the validator's refusal, by field. */
export function ledgerEventOf(payload: Json): LedgerEventPayload {
  const parsed = readPayload(ledgerEventPayloadSchema, payload)
  if (parsed.success) return parsed.data
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'ledger_event'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** An offered memory's payload, decoded — or the validator's refusal, by field. */
export function guidanceLineOf(payload: Json): GuidanceLinePayload {
  const parsed = readPayload(guidanceLinePayloadSchema, payload)
  if (parsed.success) return guidanceLinePayloadOf(parsed.data)
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'guidance_line'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** A proposed space's payload, decoded — or the validator's refusal, by field. */
export function spaceProposeOf(payload: Json): SpaceProposePayload {
  const parsed = readPayload(spaceProposePayloadSchema, payload)
  if (parsed.success) {
    const { parent, companies, ...rest } = parsed.data
    return {
      ...rest,
      parent:
        parent === null
          ? null
          : { spaceId: parent.spaceId, label: parent.label },
      companies: companies.map((c) => ({ entityId: c.entityId, name: c.name })),
    }
  }
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'space_propose'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

export type ProposeInput = {
  entityId: string
  kind: RecordKind
  /** `attribute_patch`: the `Proposal` envelope `{[slug]: {value, refs, confidence}}` */
  payload: Json
  rationale?: string
  /** defaults to the union of the payload's per-field refs for a patch */
  refs?: Array<string>
  runId?: string
  proposedBy: Actor
}

export type Suggestion = typeof suggestion.$inferSelect

/**
 * The open row `suggestion_open_integration_unique` refused this insert
 * for: same record, same kind, an integration's, and the same slugs and
 * values by the index's own expressions — so the lookup can only find the
 * row the index compared against.
 */
async function heldOpen(
  reader: Reader,
  entityId: string,
  payload: Json,
): Promise<Suggestion | undefined> {
  const proposed = JSON.stringify(payload)
  return (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.entityId, entityId),
          eq(suggestion.status, 'open'),
          eq(suggestion.kind, 'attribute_patch'),
          eq(suggestion.proposedByType, 'integration'),
          sql`jsonb_path_query_array(${suggestion.payload}, '$.keyvalue().key') = jsonb_path_query_array(${proposed}::jsonb, '$.keyvalue().key')`,
          sql`md5(jsonb_path_query_array(${suggestion.payload}, '$.*.value')::text) = md5(jsonb_path_query_array(${proposed}::jsonb, '$.*.value')::text)`,
        ),
      )
  ).at(0)
}

/**
 * Validate a proposal and insert it, on `reader` — `db`, or a caller's
 * transaction when the suggestion must commit with something else (a
 * `Facts.fill` conflict commits with the fill that refused it). Throws the
 * typed refusals `asFailure` passes through. An integration's identical
 * open proposal already held is returned rather than duplicated, and so is
 * a supersedes pair proposed on the record before, open or dismissed, a
 * re-file of one document to one record not yet accepted, a ledger
 * event for a revision already proposed, and an open removal of the record
 * from the same space.
 */
export async function proposeWith(
  reader: Reader,
  input: ProposeInput,
): Promise<Suggestion> {
  let refs = input.refs ?? []
  // A patch is held to the registry now, so the queue never shows a
  // proposal that could not have been accepted when it was made.
  if (input.kind === 'attribute_patch') {
    const { registry } = await patchAnchor(
      reader,
      input.entityId,
      input.runId ?? null,
    )
    const checked = validateProposal(registry, input.payload)
    if (!checked.ok) throw invalid(checked.issues)
    refs = input.refs ?? proposalRefs(checked.proposal)
  }
  // An identity is held to its shape now for the same reason: the card
  // draws it field by field, and the accept path resolves from it.
  if (input.kind === 'identity') identityOf(input.payload)
  // A document kind likewise: never `other`, never off-enum.
  if (input.kind === 'document_kind') documentKindOf(input.payload)
  // A note likewise: the card draws its title and body, and
  // the accept path renders the body into the note it writes.
  if (input.kind === 'note') noteOf(input.payload)
  // A space tag likewise: a space id and the path it was read as.
  if (input.kind === 'space_tag') spaceTagOf(input.payload)
  // A task likewise: a title, a due date or none, and the record it is about.
  if (input.kind === 'task') taskOf(input.payload)
  // An offered memory likewise; `proposeMemoryWith` is its usual door.
  if (input.kind === 'guidance_line') guidanceLineOf(input.payload)
  // One open removal per (record, space): a second proposal while one waits
  // hands back the waiting row, whichever run asked.
  if (input.kind === 'space_untag') {
    const { spaceId } = spaceUntagOf(input.payload)
    const { entityId } = input
    return reader.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`space_untag:${entityId}:${spaceId}`}))`,
      )
      const held = await heldUntag(tx, entityId, spaceId)
      return held ?? (await insertSuggestion(tx, input, refs))
    })
  }
  // A newer version is proposed once per pair on a record, ever: an open or
  // a dismissed row for it is handed back and nothing new is written.
  if (input.kind === 'supersedes') {
    const pair = supersedesOf(input.payload)
    const { entityId } = input
    return reader.transaction(async (tx) => {
      // Serializes two intakes of one pair; the read below is then the truth.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`supersedes:${entityId}:${pair.newerId}:${pair.olderId}`}))`,
      )
      const held = await heldPair(tx, entityId, pair)
      return held ?? (await insertSuggestion(tx, input, refs))
    })
  }
  // A re-file is proposed once per (document, destination) unless it was
  // accepted: an open or a rejected row is handed back, so a re-sync or a
  // replayed poll page writes nothing new.
  if (input.kind === 'refile_document') {
    const move = refileDocumentOf(input.payload)
    if (move.documentId !== input.entityId)
      throw invalid([
        {
          slug: 'documentId',
          message: 'documentId: a re-file sits on the document it moves',
        },
      ])
    return reader.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`refile:${move.documentId}:${move.toEntityId}`}))`,
      )
      const held = await heldRefile(tx, move)
      return held ?? (await insertSuggestion(tx, input, refs))
    })
  }
  // A ledger event is proposed once per (document, revision), whatever
  // became of it: a replayed revision or a re-extraction writes nothing new.
  if (input.kind === 'ledger_event') {
    const event = ledgerEventOf(input.payload)
    if (event.companyId !== input.entityId)
      throw invalid([
        {
          slug: 'companyId',
          message: 'companyId: a ledger event sits on the company it moves',
        },
      ])
    return reader.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`ledger:${event.documentId}:${event.revisionId}`}))`,
      )
      const held = await heldLedgerEvent(tx, event.documentId, event.revisionId)
      return held ?? (await insertSuggestion(tx, input, refs))
    })
  }
  return insertSuggestion(reader, input, refs)
}

/** The ledger event already proposed for this revision, in any status. */
export async function heldLedgerEvent(
  reader: Reader,
  documentId: string,
  revisionId: string,
): Promise<Suggestion | undefined> {
  return (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'ledger_event'),
          sql`${suggestion.payload} ->> 'documentId' = ${documentId}`,
          sql`${suggestion.payload} ->> 'revisionId' = ${revisionId}`,
        ),
      )
      .limit(1)
  ).at(0)
}

/** The open removal of this record from this space, if any. */
async function heldUntag(
  reader: Reader,
  entityId: string,
  spaceId: string,
): Promise<Suggestion | undefined> {
  return (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'space_untag'),
          eq(suggestion.entityId, entityId),
          eq(suggestion.status, 'open'),
          sql`${suggestion.payload} ->> 'spaceId' = ${spaceId}`,
        ),
      )
      .limit(1)
  ).at(0)
}

/** The open or rejected re-file of this document to this record, if any. */
async function heldRefile(
  reader: Reader,
  move: RefileDocumentPayload,
): Promise<Suggestion | undefined> {
  return (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'refile_document'),
          eq(suggestion.entityId, move.documentId),
          ne(suggestion.status, 'accepted'),
          sql`${suggestion.payload} ->> 'toEntityId' = ${move.toEntityId}`,
        ),
      )
      .limit(1)
  ).at(0)
}

/**
 * The supersedes row already proposed for this pair on this record, whatever
 * its status. Per record: a deck filed on a company and its deal is offered
 * on both.
 */
async function heldPair(
  reader: Reader,
  entityId: string,
  pair: SupersedesPayload,
): Promise<Suggestion | undefined> {
  return (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'supersedes'),
          eq(suggestion.entityId, entityId),
          sql`${suggestion.payload} ->> 'newerId' = ${pair.newerId}`,
          sql`${suggestion.payload} ->> 'olderId' = ${pair.olderId}`,
        ),
      )
      .limit(1)
  ).at(0)
}

async function insertSuggestion(
  reader: Reader,
  input: ProposeInput,
  refs: Array<string>,
): Promise<Suggestion> {
  const row = (
    await reader
      .insert(suggestion)
      .values({
        entityId: input.entityId,
        kind: input.kind,
        payload: input.payload,
        rationale: input.rationale ?? null,
        refs,
        runId: input.runId ?? null,
        proposedByType: input.proposedBy.type,
        proposedById:
          input.proposedBy.type === 'system' ? null : input.proposedBy.id,
      })
      // The only unique index a fresh row can collide with is the open
      // integration proposal's (the id is minted by the database).
      .onConflictDoNothing()
      .returning()
  ).at(0)
  if (row) return row
  const held = await heldOpen(reader, input.entityId, input.payload)
  // Decided between the refused insert and this read: the next try inserts.
  if (!held) throw new Error('an identical open suggestion closed mid-insert')
  return held
}

export const proposeProgram = Effect.fn('proposeProgram')(function* (
  input: ProposeInput,
): Effect.fn.Return<Suggestion, SuggestionFailure> {
  return yield* Effect.tryPromise({
    try: () => proposeWith(db, input),
    catch: asFailure,
  })
})

// ---------- a proposed space ----------

export type ProposeSpaceInput = {
  payload: SpaceProposePayload
  runId?: string
  proposedBy: Actor
}

/** What the proposer did: the card, or why there is none. */
export type ProposedSpace =
  | { outcome: 'proposed'; row: Suggestion }
  /** An earlier proposal of the same group holds it back. */
  | { outcome: 'held' }
  /** None of its companies fits nowhere any longer. */
  | { outcome: 'gone' }

/**
 * The lock a proposed space's proposer and its accept both take, so a card
 * is never written for companies an accept is filing meanwhile.
 */
export async function lockSpaceProposals(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('space_propose'))`)
}

/** Every open or dismissed proposed space, by the companies it names. */
export async function priorSpaceProposals(
  reader: Reader,
): Promise<Array<PriorProposal>> {
  const rows = await reader
    .select({ status: suggestion.status, payload: suggestion.payload })
    .from(suggestion)
    .where(
      and(
        eq(suggestion.kind, 'space_propose'),
        ne(suggestion.status, 'accepted'),
      ),
    )
  return rows.flatMap((r): Array<PriorProposal> => {
    if (r.status === 'accepted') return []
    const parsed = readPayload(spaceProposePayloadSchema, r.payload)
    return parsed.success
      ? [
          {
            status: r.status,
            companies: parsed.data.companies.map((c) => c.entityId),
          },
        ]
      : []
  })
}

/** The companies among `ids` that still fit nowhere: read, matched to none, filed in none. */
async function stillNowhere(
  reader: Reader,
  ids: ReadonlyArray<string>,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const rows = await reader.execute<{ id: string }>(sql`
    select e.id
    from entity e
    join placement_check pc on pc.entity_id = e.id and pc.outcome = 'no_match'
    where e.id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
      and e.kind = 'company'
      and e.merged_into_id is null
      and e.archived_at is null
      and not exists (select 1 from entity_space es where es.entity_id = e.id)
  `)
  return new Set(rows.rows.map((r) => r.id))
}

/**
 * Propose a space the map is missing: one `space_propose` row on no record,
 * naming only the companies that still fit nowhere. Nothing when none does,
 * or when an earlier proposal of the same group holds it back (`heldBack`).
 * The read and the insert run under `lockSpaceProposals`, which an accept
 * also takes, so two proposers never both write one group and no card
 * names a company an accept just filed.
 */
export async function proposeSpaceWith(
  reader: Reader,
  input: ProposeSpaceInput,
): Promise<ProposedSpace> {
  const proposed = spaceProposeOf(input.payload)
  return reader.transaction(async (tx): Promise<ProposedSpace> => {
    await lockSpaceProposals(tx)
    const left = await stillNowhere(
      tx,
      proposed.companies.map((c) => c.entityId),
    )
    const companies = proposed.companies.filter((c) => left.has(c.entityId))
    if (companies.length === 0) return { outcome: 'gone' }
    const group = companies.map((c) => c.entityId)
    if (heldBack(group, await priorSpaceProposals(tx)))
      return { outcome: 'held' }
    const n = companies.length
    const row = (
      await tx
        .insert(suggestion)
        .values({
          entityId: null,
          kind: 'space_propose',
          payload: { ...proposed, companies },
          rationale: `${String(n)} ${n === 1 ? 'company was' : 'companies were'} read and fit no space`,
          refs: [],
          runId: input.runId ?? null,
          proposedByType: input.proposedBy.type,
          proposedById:
            input.proposedBy.type === 'system' ? null : input.proposedBy.id,
        })
        .returning()
    ).at(0)
    if (!row) throw new Error('suggestion insert returned no row')
    return { outcome: 'proposed', row }
  })
}

// ---------- offered memory ----------

/** A memory an assistant or Ask offers, by ids; the words are read here. */
export type ProposeMemoryInput = {
  text: string
  for:
    | { kind: 'fund' }
    | { kind: 'space'; spaceId: string }
    | { kind: 'person'; userId: string }
  /** The live line at the same place it would replace. */
  replacesId?: string
  rationale?: string
  refs?: Array<string>
  runId?: string
  proposedBy: Actor
}

/**
 * Offer a memory: a `guidance_line` row and nothing else. A space's offer
 * sits on the space's record; the fund's and a person's on none. The
 * space must be live and the replaced line live at the same place; the
 * space's path and the replaced wording are stored for the card to read.
 */
export async function proposeMemoryWith(
  reader: Reader,
  input: ProposeMemoryInput,
): Promise<Suggestion> {
  const whom: GuidanceLineFor =
    input.for.kind === 'space'
      ? {
          kind: 'space',
          spaceId: input.for.spaceId,
          label: await liveSpaceLabel(reader, input.for.spaceId),
        }
      : input.for
  const spaceId = whom.kind === 'space' ? whom.spaceId : null
  const userId = whom.kind === 'person' ? whom.userId : null
  const replaced =
    input.replacesId === undefined
      ? undefined
      : (await memoryLineById(reader, input.replacesId)).at(0)
  if (
    input.replacesId !== undefined &&
    (replaced === undefined ||
      replaced.endedAt !== null ||
      replaced.spaceId !== spaceId ||
      replaced.userId !== userId)
  )
    throw invalid([
      {
        slug: 'replaces',
        message: 'replaces: no live memory there by that id',
      },
    ])
  const payload = guidanceLineOf({
    text: input.text,
    for: whom,
    ...(replaced === undefined
      ? {}
      : { replaces: { lineId: replaced.id, text: replaced.text } }),
  })
  const row = (
    await reader
      .insert(suggestion)
      .values({
        entityId: spaceId,
        kind: 'guidance_line',
        payload,
        rationale: input.rationale ?? null,
        refs: input.refs ?? [],
        runId: input.runId ?? null,
        proposedByType: input.proposedBy.type,
        proposedById:
          input.proposedBy.type === 'system' ? null : input.proposedBy.id,
      })
      .returning()
  ).at(0)
  if (!row) throw new Error('suggestion insert returned no row')
  return row
}

/** A live space's path of names, `Energy › Storage`; refused otherwise. */
async function liveSpaceLabel(
  reader: Reader,
  spaceId: string,
): Promise<string> {
  const row = (
    await reader
      .select({
        archived: sql<boolean>`exists (
          select 1 from space arch
          where arch.path @> ${space.path} and arch.archived_at is not null
        )`,
        label: sql<string>`(
          select string_agg(e.canonical_name, ' › ' order by nlevel(a.path))
          from space a join entity e on e.id = a.entity_id
          where a.path @> ${space.path}
        )`,
      })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(eq(space.entityId, spaceId), isNull(entity.mergedIntoId)))
  ).at(0)
  if (!row || row.archived)
    throw new EntityNotFound({
      entityId: spaceId,
      message: 'That space no longer exists',
    })
  return row.label
}

export const proposeMemoryProgram = Effect.fn('proposeMemoryProgram')(
  function* (
    input: ProposeMemoryInput,
  ): Effect.fn.Return<Suggestion, SuggestionFailure> {
    return yield* Effect.tryPromise({
      try: () => proposeMemoryWith(db, input),
      catch: asFailure,
    })
  },
)

// ---------- discovery cards ----------

export type DiscoveryProposeInput = {
  kind: DiscoveryKind
  /** `AddRecordPayload` or `FileRecordPayload`; the domain is normalized here. */
  payload: Json
  rationale?: string
  refs?: Array<string>
  runId?: string
  proposedBy: Actor
}

/**
 * What a discovery proposal came to.
 * - `proposed`: a new open card.
 * - `merged`: an open card for this (space, domain) already stood; this
 *   find's evidence, refs and watch were appended to it.
 * - `dismissed`: the domain is dismissed from the space; nothing was written.
 */
export type DiscoveryProposed =
  | { outcome: 'proposed'; suggestion: Suggestion }
  | { outcome: 'merged'; suggestion: Suggestion }
  | { outcome: 'dismissed' }

/** The payload decoded, its domain normalized, and the record it sits on. */
function discoveryRow(input: DiscoveryProposeInput): {
  spaceId: string
  domain: string
  entityId: string | null
  payload: Json
} {
  const card =
    input.kind === 'add_record'
      ? { ...addRecordOf(input.payload), entityId: null }
      : fileRecordOf(input.payload)
  const domain = normalizeDomain(card.domain)
  if (domain === null)
    throw invalid([
      { slug: 'domain', message: `domain: ${card.domain} names no company` },
    ])
  const payload: Json =
    input.kind === 'add_record'
      ? { ...addRecordOf(input.payload), domain }
      : { ...fileRecordOf(input.payload), domain }
  return { spaceId: card.spaceId, domain, entityId: card.entityId, payload }
}

/**
 * The first `cap` distinct elements of two jsonb arrays, old first, keyed by
 * `key` (an element's text when null): a merge never reorders what a card
 * already shows.
 */
const unionJsonb = (
  held: SQL,
  found: SQL,
  key: 'url' | null,
  cap: number,
): SQL => {
  const by = key === null ? sql.raw(`t.e #>> '{}'`) : sql.raw(`t.e ->> 'url'`)
  return sql`(select coalesce(jsonb_agg(k.e order by k.ord), '[]'::jsonb) from (
    select d.e, d.ord from (
      select distinct on (${by}) t.e, t.ord
      from jsonb_array_elements(coalesce(${held}, '[]'::jsonb) || coalesce(${found}, '[]'::jsonb)) with ordinality as t(e, ord)
      order by ${by}, t.ord
    ) d order by d.ord limit ${sql.raw(String(cap))}
  ) k)`
}

/**
 * Insert a discovery card, or merge into the open one for its (space,
 * domain) in the same statement: `ON CONFLICT` on
 * `suggestion_open_discovery_unique` appends the evidence (by URL), the
 * refs and the finding watches. The card's kind, name and record stay as
 * first proposed.
 */
async function upsertDiscovery(
  tx: Tx,
  input: DiscoveryProposeInput,
  row: { entityId: string | null; payload: Json },
): Promise<{ id: string; inserted: boolean }> {
  const proposedById =
    input.proposedBy.type === 'system' ? null : input.proposedBy.id
  const result = await tx.execute<{ id: string; inserted: boolean }>(sql`
    insert into suggestion as s
      (entity_id, kind, payload, rationale, refs, run_id, proposed_by_type, proposed_by_id)
    values (
      ${row.entityId}::uuid,
      ${input.kind}::suggestion_kind,
      ${JSON.stringify(row.payload)}::jsonb,
      ${input.rationale ?? null},
      array(select jsonb_array_elements_text(${JSON.stringify(input.refs ?? [])}::jsonb)),
      ${input.runId ?? null}::uuid,
      ${input.proposedBy.type}::actor_type,
      ${proposedById}
    )
    on conflict ((payload ->> 'spaceId'), (payload ->> 'domain'))
      where status = 'open' and suggestion_is_discovery(kind)
    do update set
      payload = s.payload || jsonb_build_object(
        'evidence', ${unionJsonb(sql.raw(`s.payload -> 'evidence'`), sql.raw(`excluded.payload -> 'evidence'`), 'url', MAX_EVIDENCE)},
        'watchIds', ${unionJsonb(sql.raw(`s.payload -> 'watchIds'`), sql.raw(`excluded.payload -> 'watchIds'`), null, MAX_WATCHES)}
      ),
      refs = array(
        select d.r from (
          select distinct on (u.r) u.r, u.ord
          from unnest(s.refs || excluded.refs) with ordinality as u(r, ord)
          order by u.r, u.ord
        ) d order by d.ord
      )
    returning s.id, (s.xmax = 0) as inserted
  `)
  const out = result.rows.at(0)
  if (!out) throw new Error('a discovery upsert returned no row')
  return out
}

/** Whether `domain` (normalized) is dismissed from the space's cards. */
export async function isDismissed(
  reader: Reader,
  spaceId: string,
  domain: string,
): Promise<boolean> {
  const hit = (
    await reader
      .select({ domain: spaceWatchDismissal.domain })
      .from(spaceWatchDismissal)
      .where(
        and(
          eq(spaceWatchDismissal.spaceId, spaceId),
          eq(spaceWatchDismissal.domain, domain),
        ),
      )
  ).at(0)
  return hit !== undefined
}

/**
 * Propose an `add_record` or `file_record` card for a space.
 * - The dismissal read and the upsert share one transaction: a domain
 *   dismissed from the space writes nothing, ever.
 * - One open card per (space, domain): a later find merges into it
 *   (`upsertDiscovery`) rather than proposing again.
 * - `add_record` has no record, so its `entity_id` is null; a `file_record`
 *   row sits on the record it would file.
 */
export async function proposeDiscoveryWith(
  reader: Reader,
  input: DiscoveryProposeInput,
): Promise<DiscoveryProposed> {
  const { spaceId, domain, entityId, payload } = discoveryRow(input)
  return reader.transaction(async (tx): Promise<DiscoveryProposed> => {
    const target = (
      await tx
        .select({ id: space.entityId })
        .from(space)
        .where(eq(space.entityId, spaceId))
    ).at(0)
    if (!target)
      throw new EntityNotFound({
        entityId: spaceId,
        message: 'That space no longer exists',
      })
    if (entityId !== null) {
      const record = (
        await tx
          .select({ id: entity.id })
          .from(entity)
          .where(eq(entity.id, entityId))
      ).at(0)
      if (!record)
        throw new EntityNotFound({ entityId, message: 'Record not found' })
    }
    if (await isDismissed(tx, spaceId, domain)) return { outcome: 'dismissed' }
    const { id, inserted } = await upsertDiscovery(tx, input, {
      entityId,
      payload,
    })
    const row = (
      await tx.select().from(suggestion).where(eq(suggestion.id, id))
    ).at(0)
    if (!row) throw new Error('a discovery card vanished mid-transaction')
    return { outcome: inserted ? 'proposed' : 'merged', suggestion: row }
  })
}
