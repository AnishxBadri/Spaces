import { Effect, Predicate, Result, SchemaIssue, SchemaParser } from 'effect'
import type { Schema } from 'effect'
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  activity,
  document,
  entity,
  entitySpace,
  interaction,
  interactionNote,
  link,
  note,
  space,
  spaceWatchDismissal,
  suggestion,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { parseRef } from '@spaces/core/context/ref'
import { jsonRecord } from '@spaces/core/json'
import type { Json } from '@spaces/core/json'
import { toPatch, validateProposal } from '@spaces/core/ai/schema'
import {
  EntityNotFound,
  setValuesInTx,
} from '@spaces/core/writes/attributes/values'
import type { SetValuesResult, Tx } from '@spaces/core/writes/attributes/values'
import {
  recordNameAlias,
  resolveEntity,
} from '@spaces/core/writes/entities/resolve'
import {
  readAddRecordPayload,
  readFileRecordPayload,
} from '@spaces/core/ai/discovery'
import type { ResolveResult } from '@spaces/core/writes/entities/resolve'
import { canonicalId } from '@spaces/core/writes/entities/sweep'
import {
  SuggestionInvalid,
  SuggestionNotFound,
  SuggestionNotOpen,
  UnsupportedSuggestionKind,
  addRecordOf,
  asFailure,
  documentKindOf,
  fileRecordOf,
  guidanceLineOf,
  identityOf,
  invalid,
  ledgerEventOf,
  noteOf,
  patchAnchor,
  refileDocumentOf,
  registryFor,
  lockSpaceProposals,
  spaceProposeOf,
  spaceTagOf,
  spaceUntagOf,
  supersedesOf,
  taskOf,
} from '@spaces/core/writes/suggestions/propose'
import type {
  Suggestion,
  SuggestionFailure,
  SuggestionKind,
} from '@spaces/core/writes/suggestions/propose'
import type { CaptureObject } from '@spaces/core/writes/ai/capture-read'
import {
  MemoryInvalid,
  MemoryNotFound,
  MemoryRefused,
  changeMemoryInTx,
  rememberInTx,
  setSpaceCriteriaLine,
} from '@spaces/core/writes/standing/write'
import type { DomainEvent } from '@spaces/sdk'
import {
  EXAMPLES_PER_SPACE,
  moveFilingInSplit,
  setPlacementExample,
} from '@spaces/core/writes/filings/write'
import {
  lockSpaceSplit,
  spaceSplitOf,
} from '@spaces/core/writes/suggestions/split'
import { liveCriteriaId } from '@spaces/core/writes/standing/read'
import { createSpaceRow } from '#/lib/server/shared'
import { enqueueSpaceFingerprintsProgram } from '#/lib/spaces/fingerprint'
import { fitsNowhereProgram } from '#/lib/spaces/fits-nowhere'
import { ADMIN_ACCEPTS_SPACE, ADMIN_DECIDES_SPACE } from '#/lib/inbox/new-space'
import { alreadyDecidedMessage } from '#/lib/inbox/held'
import {
  SupersedesRefused,
  markNewerVersionInTx,
  supersedesMessage,
} from '@spaces/core/writes/links/supersedes'
import type { NewerVersionWritten } from '@spaces/core/writes/links/supersedes'
import { writeSuggestedNoteInTx } from '#/lib/notes/from-suggestion'
import {
  insertSpaceTag,
  isLiveSpace,
  restampUntaggedProgram,
  untagByHand,
} from '#/lib/spaces/tag'
import { liveSpaceSql } from '#/lib/spaces/live'
import { drainEventsProgram } from '#/lib/events/emit'
import { setPersonCompanyInTx } from '#/lib/people/companies'
import { afterValuesWrite } from '#/lib/records/after-values-write'
import { enqueuePlacementsProgram } from '#/lib/spaces/place-enqueue'
import { insertTaskInTx } from '#/lib/tasks/create'
import { proposeNewerVersionProgram } from '@spaces/core/writes/documents/newer-version'
import { documentFilingRefusal } from '@spaces/core/documents/filing'
import type { DocumentFilingTarget } from '@spaces/core/documents/filing'
import { enqueueRestamp } from '#/lib/ai/enqueue-restamp'
import {
  chainCardDecidedProgram,
  wakeRunsOnCardsProgram,
} from '#/lib/ai/chain-resume'
import { fileDocumentInTx, unfileDocumentInTx } from '#/lib/documents/refile'
import { markInput, roundInput } from '#/lib/portfolio/inputs'
import {
  addMarkProgram,
  addRoundProgram,
  portfolioWriteMessage,
} from '#/lib/portfolio/write'

/**
 * Deciding a suggestion: accept and reject. `proposeProgram` (re-exported
 * above) writes a `suggestion` row and nothing else, so a model or a prompt
 * injection can at worst put noise in a queue.
 *
 * - `acceptProgram` is the only way a suggestion becomes a value: an
 *   `attribute_patch` goes through `setValuesInTx` with the **accepter** as
 *   actor, `source = 'suggestion'` and the row's id and refs as the receipt
 *   on every `attribute_event`.
 * - Accept locks the row (`for update`, refusing anything not `open`),
 *   writes and flips in **one** transaction: two racing accepts serialize
 *   and the second is refused. Any refusal rolls back; the row stays `open`.
 * - `rejectProgram` closes a row and writes nothing else.
 * - A captured page is anchored on its own document: a patch is held to the
 *   object it was read against (`patchAnchor`) and lands on the record the
 *   page is filed on; an identity files the page on the person.
 */

/** Only a person accepts or rejects: the decision is what `decided_by` names. */
export type Decider = { type: 'user'; id: string }

/** A row of a record kind, its record known present. */
type Anchored = Suggestion & { entityId: string }

/** The record a record kind's row is about; only `add_record` has none. */
function anchored(row: Suggestion): Anchored {
  const { entityId } = row
  if (entityId === null)
    throw new EntityNotFound({ entityId: row.id, message: 'Record not found' })
  return { ...row, entityId }
}

/** Read wider than `Decider` on purpose: the runtime half of that claim. */
const isPerson = (actor: { type: string }): boolean => actor.type === 'user'

const KIND_LABEL: Record<SuggestionKind, string> = {
  attribute_patch: 'field change',
  note: 'note',
  ledger_event: 'ledger event',
  identity: 'identity',
  document_kind: 'document type',
  space_tag: 'space tag',
  task: 'task',
  add_record: 'new company',
  file_record: 'filing',
  supersedes: 'newer version',
  refile_document: 're-file',
  space_untag: 'removal from a space',
  guidance_line: 'memory',
  space_propose: 'new space',
  space_split: 'split of a space',
}

const isKind = (k: string): k is SuggestionKind => k in KIND_LABEL

/**
 * The sentence a caller is shown. `Effect.runPromise` rejects with the typed
 * error itself, and a tagged error with no `message` field would otherwise
 * reach a toast as an empty string.
 */
export function suggestionMessage(failure: unknown): string {
  if (failure instanceof SuggestionInvalid) return failure.message
  if (failure instanceof SuggestionNotOpen)
    return alreadyDecidedMessage(failure.status)
  if (failure instanceof SuggestionNotFound)
    return 'That suggestion no longer exists'
  if (failure instanceof UnsupportedSuggestionKind)
    return `A suggested ${isKind(failure.kind) ? KIND_LABEL[failure.kind] : failure.kind} cannot be accepted yet`
  if (failure instanceof EntityNotFound) return failure.message
  return 'Could not apply this suggestion'
}

/**
 * The record a captured page's patch applies to: the one live record of the
 * object it was read against that the page is filed on. Accepting the
 * page's identity is what files it on the person (`acceptIdentityInTx`);
 * a company page applies once it is filed on a company.
 */
async function pageTarget(
  tx: Tx,
  documentId: string,
  page: CaptureObject,
): Promise<string> {
  const ofObject =
    page.kind === null
      ? eq(entity.objectId, page.id)
      : or(
          eq(entity.objectId, page.id),
          and(isNull(entity.objectId), eq(entity.kind, page.kind)),
        )
  const filed = await tx
    .select({ id: entity.id })
    .from(link)
    .innerJoin(entity, eq(entity.id, link.toEntityId))
    .where(
      and(
        eq(link.fromEntityId, documentId),
        eq(link.relation, 'tagged_in'),
        isNull(entity.mergedIntoId),
        ofObject,
      ),
    )
  const only = filed.at(0)
  const what = page.singular.toLowerCase()
  if (only === undefined)
    throw invalid([
      {
        slug: 'record',
        message:
          page.kind === 'person'
            ? 'Accept the identity first: these fields apply to the person it matches or creates'
            : `File the page under a ${what} first: these fields apply to the ${what} it is filed under`,
      },
    ])
  if (filed.length > 1)
    throw invalid([
      {
        slug: 'record',
        message: `The page is filed under more than one ${what}: these fields apply to one`,
      },
    ])
  return only.id
}

// ---------- decide ----------

/**
 * The guarded flip, shared by accept and reject. Returns the row only when
 * this call moved it off `open`; otherwise throws the refusal naming why.
 */
async function close(
  tx: Tx,
  id: string,
  status: 'accepted' | 'rejected',
  decider: Decider,
): Promise<Suggestion> {
  const row = (
    await tx
      .update(suggestion)
      .set({ status, decidedBy: decider.id, decidedAt: new Date() })
      .where(and(eq(suggestion.id, id), eq(suggestion.status, 'open')))
      .returning()
  ).at(0)
  if (row) return row
  const held = (
    await tx
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(eq(suggestion.id, id))
  ).at(0)
  if (!held) throw new SuggestionNotFound({ id })
  throw new SuggestionNotOpen({ id, status: held.status })
}

export type Accepted =
  | { kind: 'attribute_patch'; suggestion: Suggestion; write: SetValuesResult }
  | {
      kind: 'identity'
      suggestion: Suggestion
      /** What `resolveEntity` did: attached to a known person, or created one. */
      resolved: ResolveResult
      /**
       * True when this accept added the company record to the person's
       * `companies` — or, for a captured page, filed the page on them.
       * False when it was already so, and for any other record.
       */
      linked: boolean
      /**
       * The person-reference attribute that holds the person after this
       * accept, written now or already held. Null when the payload names no
       * field, when the field no longer takes a person, or when it is
       * single-valued and already holds somebody else.
       */
      filed: string | null
    }
  | {
      kind: 'document_kind'
      suggestion: Suggestion
      /** The kind the document had, and the kind it has now. */
      from: string
      to: string
    }
  | {
      kind: 'note'
      suggestion: Suggestion
      /** The note the accept wrote. */
      noteId: string
    }
  | {
      kind: 'space_tag'
      suggestion: Suggestion
      spaceId: string
      /** False when the record was already in the space: its row stands. */
      tagged: boolean
    }
  | {
      kind: 'space_untag'
      suggestion: Suggestion
      spaceId: string
      /** False when the filing was already gone: the accept only closes. */
      removed: boolean
    }
  | {
      kind: 'task'
      suggestion: Suggestion
      /** The task the accept wrote. */
      taskId: string
    }
  | {
      kind: 'add_record'
      suggestion: Suggestion
      /** What `resolveEntity` did: created the company, or found it held. */
      resolved: ResolveResult
      /** The space it was filed in: the card's, or the hinted subspace. */
      spaceId: string
      /** False when the record was already filed there. */
      tagged: boolean
    }
  | {
      kind: 'file_record'
      suggestion: Suggestion
      entityId: string
      spaceId: string
      tagged: boolean
    }
  | {
      kind: 'supersedes'
      suggestion: Suggestion
      /** False when the link was already there: the accept only closes. */
      written: boolean
    }
  | {
      kind: 'refile_document'
      suggestion: Suggestion
      documentId: string
      fromEntityId: string
      toEntityId: string
    }
  | {
      kind: 'ledger_event'
      suggestion: Suggestion
      /** The table the accept appended to, and the row. */
      event: 'round' | 'mark'
      eventId: string
    }
  | {
      kind: 'guidance_line'
      suggestion: Suggestion
      /** The live line the offer left: written now, or already said there. */
      lineId: string
      written: boolean
    }
  | {
      kind: 'space_propose'
      suggestion: Suggestion
      /** The space the accept created. */
      spaceId: string
      /** The companies pinned in it, each followed through a merge. */
      pinned: Array<string>
      /** The pinned companies marked examples: the first five, in the card's order. */
      examples: Array<string>
    }
  | {
      kind: 'space_split'
      suggestion: Suggestion
      /** The child the accept created. */
      spaceId: string
      parentId: string
      /** The companies whose filing moved from the parent into the child. */
      moved: Array<string>
      /** Of the first five moved, the pins, marked the child's examples. */
      examples: Array<string>
    }

/**
 * Accept an identity: the named person walks through `resolveEntity` and,
 * on a company, gains it in their `companies`; then `fileIntoReference`
 * writes them into the field the claim was read off, in this transaction.
 *
 * - An exact email or LinkedIn match **attaches** (the document's name
 *   becomes an alias); no match **creates**, and near-miss names get a
 *   `duplicate_candidate`. Fuzzy never merges.
 * - `resolveEntity` commits on its own connection, before the flip. The row
 *   lock still serializes two accepts; if a later write fails the person
 *   stays, the suggestion stays open, and a retry attaches by key.
 */
async function acceptIdentityInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
  valuesWritten: Array<SetValuesResult>,
): Promise<{
  resolved: ResolveResult
  linked: boolean
  /** The person's `companies` write, owed its after-commit steps. */
  joined: SetValuesResult | null
  filed: string | null
}> {
  const claim = identityOf(row.payload)
  const recordId = await canonicalId(row.entityId, tx)
  const record = (
    await tx
      .select({ kind: entity.kind })
      .from(entity)
      .where(eq(entity.id, recordId))
  ).at(0)
  if (!record)
    throw new EntityNotFound({
      entityId: row.entityId,
      message: 'Record not found',
    })

  const resolved = await resolveEntity({
    kind: 'person',
    name: claim.name,
    keys: {
      ...(claim.email === undefined ? {} : { email: claim.email }),
      ...(claim.linkedin === undefined ? {} : { linkedin: claim.linkedin }),
    },
    // `entity_source` has no "extracted from a document" value, so `import`;
    // the real provenance rides the suggestion row (its refs cite the deck,
    // `decided_by` names the accepter).
    source: { class: 'import' },
    // The accepter, never a machine: a person decided this person exists.
    createdBy: actor.id,
    // The role the document gave them, as a birth value only: on an attach
    // the person already held keeps the title they have.
    ...(claim.role === undefined ? {} : { values: { job_title: claim.role } }),
  })
  if (resolved.entityId === recordId)
    throw invalid([
      { slug: 'identity', message: 'A person cannot be a contact at itself' },
    ])

  // A captured page is the source the person was read from, not somewhere
  // they work: it is filed on them, which is what its patch applies through.
  if (record.kind === 'document')
    return {
      resolved,
      linked: await filePageOn(tx, row, resolved.entityId, actor),
      joined: null,
      filed: null,
    }

  // The person is at the company the deck was read against. A deal or a
  // custom record is not somewhere a person works; the field below says
  // how they relate to it.
  const joined =
    record.kind === 'company'
      ? await setPersonCompanyInTx(tx, {
          personId: resolved.entityId,
          companyId: recordId,
          action: 'link',
          actor,
          source: 'suggestion',
          suggestionId: row.id,
          refs: row.refs,
        })
      : null
  // An older row names no field: it accepts as the company alone.
  const filed =
    claim.attribute === undefined
      ? null
      : await fileIntoReference(tx, {
          row,
          recordId,
          slug: claim.attribute,
          personId: resolved.entityId,
          actor,
          valuesWritten,
        })
  return { resolved, linked: joined !== null, joined, filed }
}

/**
 * File a captured page on the person its identity resolved to: the
 * `tagged_in` edge a document is filed through, and the `document.refiled`
 * line `fileDocumentProgram` writes, with the suggestion as its receipt.
 * False when the page was already filed there.
 */
async function filePageOn(
  tx: Tx,
  row: Anchored,
  personId: string,
  actor: Decider,
): Promise<boolean> {
  const added = await tx
    .insert(link)
    .values({
      fromEntityId: row.entityId,
      toEntityId: personId,
      relation: 'tagged_in',
      source: 'extracted',
      createdBy: actor.id,
    })
    .onConflictDoNothing()
    .returning({ id: link.id })
  if (added.length === 0) return false
  await tx.insert(activity).values({
    actorId: actor.id,
    verb: 'document.refiled',
    subjectEntityId: personId,
    objectEntityId: row.entityId,
    meta: { action: 'filed', target: 'record', suggestionId: row.id },
  })
  return true
}

/**
 * Add the accepted person to a person-reference attribute on the record,
 * through `setValuesInTx` — validated, logged as an `attribute_event` with
 * the suggestion as its receipt, and linked `references` like any other
 * reference write. Returns the slug when the record holds the person there
 * afterwards, else null.
 *
 * - **multi** (`founders`, `people`): appended. A person already held is not
 *   added twice — two suggestions naming one person, accepted one after the
 *   other, leave one entry — and every other entry stays as it was.
 * - **single** (`referred_by`): set only when empty. A slot already holding
 *   somebody else is the operator's to change; an accept never overwrites it.
 * - A field retired, retyped or no longer aimed at people since the proposal
 *   is skipped rather than refused: the person and their company still stand.
 *
 * The record's row is locked before its value is read, so two identities
 * accepted concurrently on one record append in turn rather than each
 * writing its own one-person list over the other's.
 */
async function fileIntoReference(
  tx: Tx,
  input: {
    row: Anchored
    recordId: string
    slug: string
    personId: string
    actor: Decider
    /** The write, owed its after-commit steps. */
    valuesWritten: Array<SetValuesResult>
  },
): Promise<string | null> {
  const { row, recordId, slug, personId, actor, valuesWritten } = input
  const def = (await registryFor(tx, recordId)).find((d) => d.slug === slug)
  if (
    def === undefined ||
    def.type !== 'record_reference' ||
    def.options.targetKind !== 'person'
  )
    return null
  const held = (
    await tx
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, recordId))
      .for('update')
  ).at(0)?.values[slug]

  let next: string | Array<string>
  if (def.options.multi) {
    const ids = Array.isArray(held) ? held.map(String) : []
    if (ids.includes(personId)) return slug
    next = [...ids, personId]
  } else {
    if (held === personId) return slug
    if (held !== undefined && held !== null) return null
    next = personId
  }
  valuesWritten.push(
    await setValuesInTx(tx, {
      entityId: recordId,
      patch: { [slug]: next },
      actor,
      source: 'suggestion',
      suggestionId: row.id,
      refs: row.refs,
    }),
  )
  return slug
}

/**
 * Accept a classification: set the document's `kind` and write one
 * `document.reclassified` row (accepter, `from`/`to`, the suggestion as
 * receipt). The document row is locked first, so `from` is the kind replaced.
 *
 * Nothing is enqueued: accepting `deck` only shows Read deck; a person
 * presses it.
 */
async function acceptDocumentKindInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ from: string; to: string }> {
  const { kind } = documentKindOf(row.payload)
  const held = (
    await tx
      .select({ kind: document.kind })
      .from(document)
      .where(eq(document.entityId, row.entityId))
      .for('update')
  ).at(0)
  if (!held)
    throw new EntityNotFound({
      entityId: row.entityId,
      message: 'Document not found',
    })
  await tx
    .update(document)
    .set({ kind })
    .where(eq(document.entityId, row.entityId))
  await tx.insert(activity).values({
    actorId: actor.id,
    verb: 'document.reclassified',
    subjectEntityId: row.entityId,
    meta: { from: held.kind, to: kind, suggestionId: row.id },
  })
  return { from: held.kind, to: kind }
}

// ---------- supersedes ----------

/**
 * Accept a newer version: `link(supersedes)` newer → older through
 * `markNewerVersionInTx`, the one supersedes writer, in this transaction —
 * the link and the closed suggestion commit together. A pair the writer
 * refuses (one side gone, the reverse already linked) refuses the accept
 * and the row stays open.
 */
async function acceptSupersedesInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<NewerVersionWritten> {
  const pair = supersedesOf(row.payload)
  try {
    return await markNewerVersionInTx(
      tx,
      { newerId: pair.newerId, olderId: pair.olderId, actorId: actor.id },
      row.id,
    )
  } catch (cause) {
    if (cause instanceof SupersedesRefused)
      throw invalid([{ slug: 'supersedes', message: supersedesMessage(cause) }])
    throw cause
  }
}

// ---------- refile_document ----------

/** What a re-file owes once its transaction commits. */
type RefileAfter = { proposeNewer: boolean; lowered: Array<string> }

/**
 * Accept a re-file: the document's edge on `from` is removed and one on
 * `to` written, by the accepter, through the re-file writers, in this
 * transaction. A document no longer filed on `from` refuses — a person or
 * an earlier accept already moved it — and the row stays open.
 */
async function acceptRefileDocumentInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{
  documentId: string
  fromEntityId: string
  toEntityId: string
  after: RefileAfter
}> {
  const move = refileDocumentOf(row.payload)
  const { documentId } = move
  const held = (
    await tx
      .select({ id: document.entityId })
      .from(document)
      .where(eq(document.entityId, documentId))
      .for('update')
  ).at(0)
  if (!held)
    throw new EntityNotFound({
      entityId: documentId,
      message: 'That document no longer exists',
    })
  const ends = await tx
    .select({
      id: entity.id,
      kind: entity.kind,
      mergedIntoId: entity.mergedIntoId,
    })
    .from(entity)
    .where(sql`${entity.id} in (${move.fromEntityId}, ${move.toEntityId})`)
  const end = (id: string) => ends.find((e) => e.id === id)
  const filing = (id: string, kind: string): DocumentFilingTarget => ({
    kind: kind === 'space' ? 'space' : 'record',
    entityId: id,
  })
  const to = end(move.toEntityId)
  if (!to || to.mergedIntoId !== null)
    throw new EntityNotFound({
      entityId: move.toEntityId,
      message: `${move.toName} no longer exists`,
    })
  const toTarget = filing(to.id, to.kind)
  const refusal = documentFilingRefusal(toTarget, to.kind)
  if (refusal !== null)
    throw invalid([{ slug: 'toEntityId', message: refusal }])
  const fromTarget = filing(
    move.fromEntityId,
    end(move.fromEntityId)?.kind ?? 'record',
  )
  const { unfiled, lowered } = await unfileDocumentInTx(tx, actor.id, {
    documentId,
    target: fromTarget,
  })
  if (!unfiled)
    throw invalid([
      {
        slug: 'fromEntityId',
        message: `${move.documentName} is no longer filed under ${move.fromName}`,
      },
    ])
  const { filed } = await fileDocumentInTx(tx, actor.id, {
    documentId,
    target: toTarget,
  })
  return {
    documentId,
    fromEntityId: move.fromEntityId,
    toEntityId: move.toEntityId,
    after: { proposeNewer: filed && toTarget.kind === 'record', lowered },
  }
}

// ---------- ledger_event ----------

/**
 * Accept a ledger event: one `round` or `mark` appended through the
 * portfolio writer, by the accepter, in this transaction, the suggestion
 * named on its activity row. The numbers are held to the server fns' own
 * validators first; a refusal carries the validator's message and the row
 * stays open. Nothing is updated or deleted.
 */
async function acceptLedgerEventInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ event: 'round' | 'mark'; eventId: string }> {
  const ledger = ledgerEventOf(row.payload)
  const by = { suggestionId: row.id, actorId: actor.id }
  const append =
    ledger.event === 'round'
      ? addRoundProgram(
          {
            ...portfolioChecked(roundInput, {
              ...ledger.proposed,
              companyId: ledger.companyId,
            }),
            ...by,
          },
          tx,
        )
      : addMarkProgram(
          { ...portfolioChecked(markInput, ledger.proposed), ...by },
          tx,
        )
  const written = await Effect.runPromise(Effect.result(append))
  if (written._tag === 'Failure')
    throw invalid([
      { slug: ledger.event, message: portfolioWriteMessage(written.failure) },
    ])
  return { event: ledger.event, eventId: written.success.id }
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** A portfolio input through its server fn's validator, or its refusal. */
function portfolioChecked<TSchema extends Schema.ConstraintDecoder<unknown>>(
  validator: TSchema,
  input: unknown,
): TSchema['Type'] {
  const checked = SchemaParser.decodeUnknownResult(validator, {
    errors: 'all',
  })(input)
  if (Result.isSuccess(checked)) return checked.success
  throw invalid(
    formatIssues(checked.failure).issues.map((i) => {
      const slug =
        (i.path ?? [])
          .map((s) => String(Predicate.isObject(s) ? s.key : s))
          .join('.') || 'ledger_event'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

// ---------- note ----------

/**
 * Accept a note: the drafted body becomes a real note by the accepter,
 * `tagged_in` the record and `derived_from` its source, in this transaction.
 * Both ends are followed through a merge; a source deleted since refuses
 * rather than write a note claiming a provenance it no longer has.
 */
async function acceptNoteInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ noteId: string }> {
  const payload = noteOf(row.payload)
  const recordId = await canonicalId(row.entityId, tx)
  const sourceId = await canonicalId(payload.sourceId, tx)
  const found = await tx
    .select({ id: entity.id })
    .from(entity)
    .where(sql`${entity.id} in (${recordId}, ${sourceId})`)
  const has = (id: string) => found.some((f) => f.id === id)
  if (!has(recordId))
    throw new EntityNotFound({
      entityId: row.entityId,
      message: 'Record not found',
    })
  if (!has(sourceId))
    throw invalid([
      {
        slug: 'sourceId',
        message: 'sourceId: what this note was drafted from no longer exists',
      },
    ])
  return writeSuggestedNoteInTx(tx, {
    payload,
    recordId,
    sourceId,
    actorId: actor.id,
  })
}

// ---------- space tag ----------

/**
 * Accept a space tag through `insertSpaceTag`: the **accepter**'s pin, with
 * the model's confidence kept. A model proposes; a person tags.
 *
 * - A merged record is tagged on its survivor; a space merged or gone
 *   refuses, and the row stays open.
 * - A record already in the space keeps its row: the suggestion closes
 *   accepted and no second `space.tagged` is written.
 */
async function acceptSpaceTagInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ spaceId: string; tagged: boolean; emit: DomainEvent | null }> {
  const { spaceId, confidence } = spaceTagOf(row.payload)
  if (!(await isLiveSpace(tx, spaceId)))
    throw new EntityNotFound({
      entityId: spaceId,
      message: 'That space no longer exists',
    })
  const recordId = await canonicalId(row.entityId, tx)
  const { tagged, emit } = await insertSpaceTag(tx, {
    entityId: recordId,
    spaceId,
    confidence: confidence ?? null,
    createdBy: actor.id,
  })
  if (tagged)
    await tx.insert(activity).values({
      actorId: actor.id,
      verb: 'space.tagged',
      subjectEntityId: recordId,
      objectEntityId: spaceId,
      meta: { suggestionId: row.id, source: 'ai' },
    })
  return { spaceId, tagged, emit }
}

// ---------- offered memory ----------

/**
 * Whether this person may see and decide an offered memory: anyone for the
 * fund or a space, only its person when it is personal. A payload that
 * does not read is left to the accept's own refusal.
 */
function decidesOffer(row: Suggestion, actor: Decider): boolean {
  if (row.kind !== 'guidance_line') return true
  const whom = jsonRecord(jsonRecord(row.payload).for)
  return whom.kind !== 'person' || whom.userId === actor.id
}

/**
 * Accept an offered memory through the memory writer, by the accepter and
 * with this row on the line: remembered at its place, or, naming a line to
 * replace, that line changed. Validated again here, since the space may
 * have been archived or the line ended since the offer. A writer refusal
 * reads as its own sentence.
 */
async function acceptGuidanceLineInTx(
  tx: Tx,
  row: Suggestion,
  actor: Decider,
): Promise<{ lineId: string; written: boolean }> {
  const offer = guidanceLineOf(row.payload)
  try {
    const { line, written } =
      offer.replaces === undefined
        ? await rememberInTx(
            tx,
            actor.id,
            offer.for.kind === 'fund'
              ? { kind: 'fund' }
              : offer.for.kind === 'space'
                ? { kind: 'space', spaceId: offer.for.spaceId }
                : { kind: 'mine' },
            offer.text,
            row.id,
          )
        : await changeMemoryInTx(
            tx,
            actor.id,
            offer.replaces.lineId,
            offer.text,
            row.id,
          )
    return { lineId: line.id, written }
  } catch (cause) {
    if (
      cause instanceof MemoryInvalid ||
      cause instanceof MemoryNotFound ||
      cause instanceof MemoryRefused
    )
      throw invalid([{ slug: 'memory', message: cause.message }])
    throw cause
  }
}

// ---------- a proposed space ----------

export { ADMIN_ACCEPTS_SPACE }

/** An admin's rewording of a proposed space, made while accepting it. */
export type SpaceRevision = { name?: string; criteria?: string }

/** Whether the person is an admin, read in the accept's transaction. */
async function isAdmin(tx: Tx, userId: string): Promise<boolean> {
  const row = (
    await tx.select({ role: user.role }).from(user).where(eq(user.id, userId))
  ).at(0)
  return row?.role === 'admin'
}

/**
 * Accept a proposed space, as an admin only: the space under its parent
 * (or at the top), its criteria through the standing-line writer, and each
 * company still live pinned in it by the accepter, the first five marked
 * examples, all in the caller's transaction. The name and criteria may be
 * reworded, and are held to the payload's limits again. A parent gone or
 * archived since refuses, as does a card whose every company is gone.
 */
async function acceptSpaceProposeInTx(
  tx: Tx,
  row: Suggestion,
  actor: Decider,
  revise: SpaceRevision | undefined,
  owed: Array<DomainEvent | null>,
): Promise<{
  spaceId: string
  pinned: Array<string>
  examples: Array<string>
}> {
  if (!(await isAdmin(tx, actor.id)))
    throw invalid([{ slug: 'decided_by', message: ADMIN_ACCEPTS_SPACE }])
  // A proposer waits for this accept to commit, so it sees these filings.
  await lockSpaceProposals(tx)
  const proposed = spaceProposeOf(row.payload)
  const card = spaceProposeOf({
    ...proposed,
    ...(revise?.name === undefined ? {} : { name: revise.name }),
    ...(revise?.criteria === undefined ? {} : { criteria: revise.criteria }),
  })
  const parentId = card.parent?.spaceId ?? null
  if (parentId !== null) {
    const live = (
      await tx
        .select({ id: space.entityId })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId))
        .where(
          and(
            eq(space.entityId, parentId),
            isNull(entity.mergedIntoId),
            liveSpaceSql,
          ),
        )
    ).at(0)
    if (live === undefined)
      throw new EntityNotFound({
        entityId: parentId,
        message: 'The space it would sit under no longer exists',
      })
  }
  const companies: Array<string> = []
  for (const c of card.companies) {
    const recordId = await canonicalId(c.entityId, tx)
    const held = (
      await tx
        .select({ id: entity.id })
        .from(entity)
        .where(
          and(
            eq(entity.id, recordId),
            eq(entity.kind, 'company'),
            isNull(entity.mergedIntoId),
            isNull(entity.archivedAt),
          ),
        )
    ).at(0)
    if (held !== undefined && !companies.includes(recordId))
      companies.push(recordId)
  }
  if (companies.length === 0)
    throw invalid([
      {
        slug: 'companies',
        message: 'Every company this space was proposed for is gone',
      },
    ])
  const spaceId = await createSpaceRow(card.name, parentId, actor.id, tx)
  await tx.insert(activity).values({
    actorId: actor.id,
    verb: 'space.created',
    subjectEntityId: spaceId,
    meta: { suggestionId: row.id },
  })
  const line = await setSpaceCriteriaLine(tx, actor.id, spaceId, card.criteria)
  if (line?.changed === true)
    await tx.insert(activity).values({
      actorId: actor.id,
      verb: 'space.criteria_changed',
      subjectEntityId: spaceId,
      meta: { from: line.from, to: line.to },
    })
  for (const companyId of companies) {
    const { emit } = await fileDiscovered(tx, row, companyId, spaceId, actor)
    owed.push(emit)
  }
  const examples = companies.slice(0, EXAMPLES_PER_SPACE)
  for (const companyId of examples)
    await setPlacementExample(tx, {
      entityId: companyId,
      spaceId,
      isExample: true,
    })
  return { spaceId, pinned: companies, examples }
}

// ---------- a proposed split ----------

/**
 * Accept a proposed split, as an admin only: the child under its parent
 * with its criteria line, and each listed company's filing in the parent
 * moved into it through the filings writer, all in the caller's
 * transaction. An app row stays the app's, its reason the child's criteria
 * line and this card as its batch; a pin stays its person's. Of the first
 * five listed, those that are pins become the child's examples. The name
 * and criteria may be reworded. A parent gone or archived refuses; a
 * company no longer filed in the parent is skipped, and a card with none
 * left refuses.
 */
async function acceptSpaceSplitInTx(
  tx: Tx,
  row: Suggestion,
  actor: Decider,
  revise: SpaceRevision | undefined,
  owed: Array<DomainEvent | null>,
  untagged: Array<{ entityId: string; spaceId: string }>,
): Promise<{
  spaceId: string
  parentId: string
  moved: Array<string>
  examples: Array<string>
}> {
  if (!(await isAdmin(tx, actor.id)))
    throw invalid([{ slug: 'decided_by', message: ADMIN_ACCEPTS_SPACE }])
  const proposed = spaceSplitOf(row.payload)
  const card = spaceSplitOf({
    ...proposed,
    ...(revise?.name === undefined ? {} : { name: revise.name }),
    ...(revise?.criteria === undefined ? {} : { criteria: revise.criteria }),
  })
  const parentId = card.parent.spaceId
  // A proposer of this parent waits for the moves to commit.
  await lockSpaceSplit(tx, parentId)
  const live = (
    await tx
      .select({ id: space.entityId })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(
        and(
          eq(space.entityId, parentId),
          isNull(entity.mergedIntoId),
          liveSpaceSql,
        ),
      )
  ).at(0)
  if (live === undefined)
    throw new EntityNotFound({
      entityId: parentId,
      message: 'The space it would split no longer exists',
    })
  const listed: Array<string> = []
  for (const c of card.companies) {
    const recordId = await canonicalId(c.entityId, tx)
    if (!listed.includes(recordId)) listed.push(recordId)
  }
  const filedThere = new Set(
    (
      await tx
        .select({ id: entitySpace.entityId })
        .from(entitySpace)
        .where(
          and(
            eq(entitySpace.spaceId, parentId),
            inArray(entitySpace.entityId, listed),
          ),
        )
    ).map((r) => r.id),
  )
  if (!listed.some((id) => filedThere.has(id)))
    throw invalid([
      {
        slug: 'companies',
        message: 'Every company this split would move has left the space',
      },
    ])
  const spaceId = await createSpaceRow(card.name, parentId, actor.id, tx)
  await tx.insert(activity).values({
    actorId: actor.id,
    verb: 'space.created',
    subjectEntityId: spaceId,
    meta: { suggestionId: row.id, splitFrom: parentId },
  })
  const line = await setSpaceCriteriaLine(tx, actor.id, spaceId, card.criteria)
  if (line?.changed === true)
    await tx.insert(activity).values({
      actorId: actor.id,
      verb: 'space.criteria_changed',
      subjectEntityId: spaceId,
      meta: { from: line.from, to: line.to },
    })
  const lineId =
    (
      await tx.execute<{ id: string | null }>(
        sql`select ${liveCriteriaId(sql`${spaceId}::uuid`)} as id`,
      )
    ).rows.at(0)?.id ?? null
  const moved: Array<string> = []
  const pins = new Set<string>()
  for (const companyId of listed) {
    if (!filedThere.has(companyId)) continue
    const out = await moveFilingInSplit(tx, {
      entityId: companyId,
      fromSpaceId: parentId,
      toSpaceId: spaceId,
      reason: { ...(lineId === null ? {} : { lineId }), batchId: row.id },
    })
    if (!out.moved) continue
    moved.push(companyId)
    if (out.pinned) pins.add(companyId)
    owed.push(out.emit)
    untagged.push({ entityId: companyId, spaceId: parentId })
  }
  const examples = moved
    .slice(0, EXAMPLES_PER_SPACE)
    .filter((id) => pins.has(id))
  for (const companyId of examples)
    await setPlacementExample(tx, {
      entityId: companyId,
      spaceId,
      isExample: true,
    })
  return { spaceId, parentId, moved, examples }
}

// ---------- task ----------

/**
 * The write-up an action item was read from: a note the suggestion cites
 * that is still the write-up or a carried note of a meeting it also cites.
 * Null for a task proposed any other way, or once the note is gone.
 */
async function writeUpOf(
  tx: Tx,
  refs: ReadonlyArray<string>,
): Promise<string | null> {
  const parsed = refs.map(parseRef)
  const notes = parsed.flatMap((r) => (r?.kind === 'note' ? [r.entityId] : []))
  const meetings = parsed.flatMap((r) =>
    r?.kind === 'interaction' ? [r.id] : [],
  )
  if (notes.length === 0 || meetings.length === 0) return null
  const rows = await tx
    .select({ id: note.entityId })
    .from(note)
    .where(
      and(
        inArray(note.entityId, notes),
        or(
          sql`exists (select 1 from ${interaction} where ${inArray(interaction.id, meetings)} and ${interaction.noteId} = ${note.entityId})`,
          sql`exists (select 1 from ${interactionNote} where ${inArray(interactionNote.interactionId, meetings)} and ${interactionNote.noteId} = ${note.entityId})`,
        ),
      ),
    )
  // The citation order is the extractor's: the note it read comes first.
  return notes.find((id) => rows.some((r) => r.id === id)) ?? null
}

/**
 * Accept a task: one `task` row through the task writer, created by the
 * accepter and assigned to the payload's assignee (a write-up's author),
 * else the accepter, linked to the payload's record — its survivor when it
 * was merged since — and keeping the write-up it was read from. A record
 * gone since refuses, and the row stays open.
 * An assignee who has since left the workspace falls back to the accepter.
 */
async function acceptTaskInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ taskId: string }> {
  const payload = taskOf(row.payload)
  const recordId = await canonicalId(payload.entity_id, tx)
  const live = (
    await tx
      .select({ id: entity.id })
      .from(entity)
      .where(eq(entity.id, recordId))
  ).at(0)
  if (!live)
    throw new EntityNotFound({
      entityId: payload.entity_id,
      message: 'Record not found',
    })
  const named = payload.assignee_id
  const assignee =
    named === undefined
      ? undefined
      : (
          await tx.select({ id: user.id }).from(user).where(eq(user.id, named))
        ).at(0)
  const { id } = await insertTaskInTx(tx, {
    content: payload.title,
    dueDate: payload.due,
    assigneeId: assignee?.id ?? actor.id,
    createdBy: actor.id,
    entityIds: [recordId],
    sourceNoteId: await writeUpOf(tx, row.refs),
  })
  return { taskId: id }
}

// ---------- discovery cards ----------

/**
 * The live subspace under `spaceId` a hint names, by name or slug, nearest
 * first; null when none does. A hint is advice, never a refusal.
 */
async function hintedSubspace(
  tx: Tx,
  spaceId: string,
  hint: string | null,
): Promise<string | null> {
  if (hint === null) return null
  const root = (
    await tx
      .select({ path: space.path })
      .from(space)
      .where(eq(space.entityId, spaceId))
  ).at(0)
  if (!root) return null
  const match = (
    await tx
      .select({ id: space.entityId })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(
        and(
          sql`${space.path} <@ ${root.path}::ltree`,
          sql`${space.entityId} <> ${spaceId}`,
          isNull(entity.mergedIntoId),
          liveSpaceSql,
          or(
            sql`lower(${entity.canonicalName}) = lower(${hint})`,
            eq(space.slug, hint),
          ),
        ),
      )
      .orderBy(sql`nlevel(${space.path})`)
      .limit(1)
  ).at(0)
  return match?.id ?? null
}

/** File a record in a space by the accepter, with the one `space.tagged` line. */
async function fileDiscovered(
  tx: Tx,
  row: Suggestion,
  recordId: string,
  spaceId: string,
  actor: Decider,
): Promise<{ tagged: boolean; emit: DomainEvent | null }> {
  const { tagged, emit } = await insertSpaceTag(tx, {
    entityId: recordId,
    spaceId,
    confidence: null,
    createdBy: actor.id,
  })
  if (tagged)
    await tx.insert(activity).values({
      actorId: actor.id,
      verb: 'space.tagged',
      subjectEntityId: recordId,
      objectEntityId: spaceId,
      meta: { suggestionId: row.id, source: 'ai' },
    })
  return { tagged, emit }
}

/**
 * Accept "add X?": the company walks through `resolveEntity` — a domain
 * already held attaches, else it is born — and is filed in the card's space,
 * or the hinted subspace when one matches. The birth's `entity.created` is
 * drained after the accept commits, so an auto-enrich scoped to the space
 * sees the filing.
 * - `resolveEntity` commits on its own connection: a failure after it
 *   leaves the company and the card open, and a retry attaches by domain.
 */
async function acceptAddRecordInTx(
  tx: Tx,
  row: Suggestion,
  actor: Decider,
  owed: Array<DomainEvent | null>,
): Promise<{ resolved: ResolveResult; spaceId: string; tagged: boolean }> {
  const card = addRecordOf(row.payload)
  if (!(await isLiveSpace(tx, card.spaceId)))
    throw new EntityNotFound({
      entityId: card.spaceId,
      message: 'That space no longer exists',
    })
  const spaceId =
    (await hintedSubspace(tx, card.spaceId, card.subspaceHint)) ?? card.spaceId
  const resolved = await resolveEntity({
    kind: 'company',
    name: card.name,
    keys: { domain: card.domain },
    // A person decided this company exists; the card is the provenance.
    source: { class: 'manual' },
    createdBy: actor.id,
  })
  for (const alias of card.aliases)
    await recordNameAlias(resolved.entityId, alias, { class: 'manual' }, tx)
  const { tagged, emit } = await fileDiscovered(
    tx,
    row,
    resolved.entityId,
    spaceId,
    actor,
  )
  owed.push(resolved.emit, emit)
  return { resolved, spaceId, tagged }
}

/**
 * Accept a removal from a space: the filing goes through `untagByHand`, the
 * one untag writer, with the accepter as the actor and the suggestion on its
 * history line. A filing already gone is a no-op the caller still closes.
 * The caller restamps after the commit, as a removal by hand does.
 */
async function acceptSpaceUntagInTx(
  tx: Tx,
  row: Anchored,
  actor: Decider,
): Promise<{ entityId: string; spaceId: string; removed: boolean }> {
  const { spaceId } = spaceUntagOf(row.payload)
  const recordId = await canonicalId(row.entityId, tx)
  const held = (
    await tx
      .select({ entityId: entitySpace.entityId })
      .from(entitySpace)
      .where(
        and(
          eq(entitySpace.entityId, recordId),
          eq(entitySpace.spaceId, spaceId),
        ),
      )
  ).at(0)
  if (held === undefined) return { entityId: recordId, spaceId, removed: false }
  await untagByHand(tx, {
    entityId: recordId,
    spaceId,
    actorId: actor.id,
    suggestionId: row.id,
  })
  return { entityId: recordId, spaceId, removed: true }
}

/** Accept "also file X here?": the held record, followed through a merge. */
async function acceptFileRecordInTx(
  tx: Tx,
  row: Suggestion,
  actor: Decider,
  owed: Array<DomainEvent | null>,
): Promise<{ entityId: string; spaceId: string; tagged: boolean }> {
  const card = fileRecordOf(row.payload)
  if (!(await isLiveSpace(tx, card.spaceId)))
    throw new EntityNotFound({
      entityId: card.spaceId,
      message: 'That space no longer exists',
    })
  const recordId = await canonicalId(card.entityId, tx)
  const live = (
    await tx
      .select({ id: entity.id })
      .from(entity)
      .where(eq(entity.id, recordId))
  ).at(0)
  if (!live)
    throw new EntityNotFound({
      entityId: card.entityId,
      message: 'Record not found',
    })
  const { tagged, emit } = await fileDiscovered(
    tx,
    row,
    recordId,
    card.spaceId,
    actor,
  )
  owed.push(emit)
  return { entityId: recordId, spaceId: card.spaceId, tagged }
}

/**
 * The (space, domain) a discovery card's reject dismisses, or null for a
 * row that is not one.
 */
function dismissalOf(
  row: Suggestion,
): { spaceId: string; domain: string } | null {
  const card =
    row.kind === 'add_record'
      ? readAddRecordPayload(row.payload)
      : row.kind === 'file_record'
        ? readFileRecordPayload(row.payload)
        : null
  return card === null ? null : { spaceId: card.spaceId, domain: card.domain }
}

/**
 * Lock one row for its accept and refuse it unless it is still `open`. The
 * `for update` is what serializes two accepts on one row: the second waits
 * for the first to commit, then reads the status — or the shrunk payload —
 * the first left behind.
 */
async function lockOpen(tx: Tx, id: string): Promise<Suggestion> {
  const row = (
    await tx
      .select()
      .from(suggestion)
      .where(eq(suggestion.id, id))
      .for('update')
  ).at(0)
  if (!row) throw new SuggestionNotFound({ id })
  if (row.status !== 'open')
    throw new SuggestionNotOpen({ id, status: row.status })
  return row
}

/** A partial accept: the row stays `open`, holding only what is left. */
async function shrink(
  tx: Tx,
  id: string,
  rest: { [slug: string]: Json },
): Promise<Suggestion> {
  const row = (
    await tx
      .update(suggestion)
      .set({ payload: rest })
      .where(and(eq(suggestion.id, id), eq(suggestion.status, 'open')))
      .returning()
  ).at(0)
  if (!row) throw new SuggestionNotFound({ id })
  return row
}

/**
 * Accept a suggestion, whole or in part.
 *
 * - `fields` omitted: every field, and the row closes `accepted`.
 * - `fields` given: only those slugs are written. No field left → closes
 *   `accepted`; fields left → stays `open` with the accepted slugs
 *   **removed from its payload** (each `attribute_event` carries the receipt).
 * - A refused field rolls the whole transaction back: the row keeps it, open.
 * - An `identity` accepts whole; a `fields` argument is refused as invalid.
 * - A proposed space or split accepts whole, by an admin only; `revise`
 *   rewords its name and criteria. Once it commits, the companies still fitting nowhere
 *   are placed again, since the map they were read against has grown.
 */
export const acceptProgram = Effect.fn('acceptProgram')(function* (
  id: string,
  actor: Decider,
  fields?: ReadonlyArray<string>,
  /** A proposed space's or split's name and criteria, reworded by the admin accepting it. */
  revise?: SpaceRevision,
): Effect.fn.Return<Accepted, SuggestionFailure> {
  // `Decider` admits only a person; this checks it again at runtime for a
  // caller past the type. An integration (an MCP token) proposes, it never
  // accepts.
  if (!isPerson(actor))
    return yield* invalid([
      {
        slug: 'decided_by',
        message: 'decided_by: only a person accepts a suggestion',
      },
    ])
  // The events an accept owes — a space tag's or a discovery's `filed` —
  // dispatched once the commit lands.
  const owed: Array<DomainEvent | null> = []
  // A removal's restamp, also after the commit.
  const untagged: Array<{ entityId: string; spaceId: string }> = []
  // A re-file's follow-ups, also after the commit.
  const refiled: Array<{ documentId: string; after: RefileAfter }> = []
  // The other open cards for one pair a supersedes accept closed.
  const closedAlongside: Array<string> = []
  // A space an accepted proposal created (and a split's parent, whose
  // filings moved), fingerprinted after the commit.
  const created: Array<string> = []
  // Values writes whose embed work and events run once the commit lands;
  // a rolled-back accept never reaches them.
  const valuesWritten: Array<SetValuesResult> = []
  const accepted = yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const locked = await lockOpen(tx, id)
        if (locked.kind === 'add_record' || locked.kind === 'file_record') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a discovery card is accepted whole',
              },
            ])
          if (locked.kind === 'add_record') {
            const { resolved, spaceId, tagged } = await acceptAddRecordInTx(
              tx,
              locked,
              actor,
              owed,
            )
            const decided = await close(tx, id, 'accepted', actor)
            return {
              kind: 'add_record',
              suggestion: decided,
              resolved,
              spaceId,
              tagged,
            } satisfies Accepted
          }
          const { entityId, spaceId, tagged } = await acceptFileRecordInTx(
            tx,
            locked,
            actor,
            owed,
          )
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'file_record',
            suggestion: decided,
            entityId,
            spaceId,
            tagged,
          } satisfies Accepted
        }
        if (locked.kind === 'space_propose') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a new space is accepted whole; its name and criteria are reworded instead',
              },
            ])
          const made = await acceptSpaceProposeInTx(
            tx,
            locked,
            actor,
            revise,
            owed,
          )
          created.push(made.spaceId)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'space_propose',
            suggestion: decided,
            ...made,
          } satisfies Accepted
        }
        if (locked.kind === 'space_split') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a split is accepted whole; its name and criteria are reworded instead',
              },
            ])
          const made = await acceptSpaceSplitInTx(
            tx,
            locked,
            actor,
            revise,
            owed,
            untagged,
          )
          created.push(made.spaceId, made.parentId)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'space_split',
            suggestion: decided,
            ...made,
          } satisfies Accepted
        }
        // A personal offer does not exist for anyone but its person.
        if (!decidesOffer(locked, actor)) throw new SuggestionNotFound({ id })
        if (locked.kind === 'guidance_line') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a memory is accepted whole',
              },
            ])
          const { lineId, written } = await acceptGuidanceLineInTx(
            tx,
            locked,
            actor,
          )
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'guidance_line',
            suggestion: decided,
            lineId,
            written,
          } satisfies Accepted
        }
        const row = anchored(locked)
        if (row.kind === 'identity') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: an identity is accepted whole, not by field',
              },
            ])
          const { resolved, linked, joined, filed } = await acceptIdentityInTx(
            tx,
            row,
            actor,
            valuesWritten,
          )
          if (joined) valuesWritten.push(joined)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'identity',
            suggestion: decided,
            resolved,
            linked,
            filed,
          } satisfies Accepted
        }
        if (row.kind === 'document_kind') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a document kind is accepted whole, not by field',
              },
            ])
          const { from, to } = await acceptDocumentKindInTx(tx, row, actor)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'document_kind',
            suggestion: decided,
            from,
            to,
          } satisfies Accepted
        }
        if (row.kind === 'note') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a note is accepted whole, not by field',
              },
            ])
          const { noteId } = await acceptNoteInTx(tx, row, actor)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'note',
            suggestion: decided,
            noteId,
          } satisfies Accepted
        }
        if (row.kind === 'space_tag') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a space tag is accepted whole, not by field',
              },
            ])
          const { spaceId, tagged, emit } = await acceptSpaceTagInTx(
            tx,
            row,
            actor,
          )
          owed.push(emit)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'space_tag',
            suggestion: decided,
            spaceId,
            tagged,
          } satisfies Accepted
        }
        if (row.kind === 'space_untag') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a removal from a space is accepted whole, not by field',
              },
            ])
          const { removed, ...filing } = await acceptSpaceUntagInTx(
            tx,
            row,
            actor,
          )
          if (removed) untagged.push(filing)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'space_untag',
            suggestion: decided,
            spaceId: filing.spaceId,
            removed,
          } satisfies Accepted
        }
        if (row.kind === 'task') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a task is accepted whole, not by field',
              },
            ])
          const { taskId } = await acceptTaskInTx(tx, row, actor)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'task',
            suggestion: decided,
            taskId,
          } satisfies Accepted
        }
        if (row.kind === 'supersedes') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a newer version is accepted whole, not by field',
              },
            ])
          const { written, closed } = await acceptSupersedesInTx(tx, row, actor)
          closedAlongside.push(...closed)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'supersedes',
            suggestion: decided,
            written,
          } satisfies Accepted
        }
        if (row.kind === 'refile_document') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message: 'fields: a re-file is accepted whole, not by field',
              },
            ])
          const { after, ...moved } = await acceptRefileDocumentInTx(
            tx,
            row,
            actor,
          )
          refiled.push({ documentId: moved.documentId, after })
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'refile_document',
            suggestion: decided,
            ...moved,
          } satisfies Accepted
        }
        if (row.kind === 'ledger_event') {
          if (fields !== undefined)
            throw invalid([
              {
                slug: 'fields',
                message:
                  'fields: a ledger event is accepted whole, not by field',
              },
            ])
          const { event, eventId } = await acceptLedgerEventInTx(tx, row, actor)
          const decided = await close(tx, id, 'accepted', actor)
          return {
            kind: 'ledger_event',
            suggestion: decided,
            event,
            eventId,
          } satisfies Accepted
        }
        if (row.kind !== 'attribute_patch')
          throw new UnsupportedSuggestionKind({ id, kind: row.kind })

        let picked: Json = row.payload
        let rest: { [slug: string]: Json } = {}
        if (fields !== undefined) {
          const envelope = jsonRecord(row.payload)
          const absent = fields.filter((slug) => !(slug in envelope))
          if (fields.length === 0 || absent.length > 0)
            throw invalid(
              (fields.length === 0 ? ['fields'] : absent).map((slug) => ({
                slug,
                message: `${slug}: not proposed by this suggestion`,
              })),
            )
          const chosen = new Set(fields)
          const entries = Object.entries(envelope)
          picked = Object.fromEntries(entries.filter(([s]) => chosen.has(s)))
          rest = Object.fromEntries(entries.filter(([s]) => !chosen.has(s)))
        }

        // Validated again: the registry the proposal was checked against
        // may have moved (an option archived, an attribute retired).
        const { registry, page } = await patchAnchor(
          tx,
          row.entityId,
          row.runId,
        )
        const checked = validateProposal(registry, picked)
        if (!checked.ok) throw invalid(checked.issues)
        const { patch, claims } = toPatch(registry, checked.proposal)
        // A record_reference is proposed as an identity claim, not an id,
        // and accept cannot resolve one. Refused whole rather than
        // half-applied.
        const unresolved = Object.keys(claims)
        if (unresolved.length > 0)
          throw invalid(
            unresolved.map((slug) => ({
              slug,
              message: `${slug}: a proposed record reference cannot be accepted yet`,
            })),
          )

        const write = await setValuesInTx(tx, {
          // A captured page's patch lands on the record the page is filed
          // on, never on the document.
          entityId:
            page === null
              ? row.entityId
              : await pageTarget(tx, row.entityId, page),
          patch,
          actor,
          source: 'suggestion',
          suggestionId: row.id,
          refs: row.refs,
        })
        valuesWritten.push(write)
        const decided =
          Object.keys(rest).length === 0
            ? await close(tx, id, 'accepted', actor)
            : await shrink(tx, id, rest)
        return {
          kind: 'attribute_patch',
          suggestion: decided,
          write,
        } satisfies Accepted
      }),
    catch: asFailure,
  })
  // Each event is in the outbox already, written in the accept's transaction.
  if (owed.some((event) => event !== null)) yield* drainEventsProgram()
  // A person accepting "Add" made the company: the filing chain places it.
  if (accepted.kind === 'add_record' && accepted.resolved.action === 'created')
    yield* enqueuePlacementsProgram([
      { companyId: accepted.resolved.entityId, memberId: actor.id },
    ])
  if (created.length > 0) {
    yield* enqueueSpaceFingerprintsProgram(created)
    // The map grew: every company still fitting nowhere is read against it.
    const left = yield* fitsNowhereProgram().pipe(
      Effect.catch((failure) =>
        Effect.logWarning('accept: fits-nowhere read failed', failure).pipe(
          Effect.as({ count: 0, companies: [] }),
        ),
      ),
    )
    yield* enqueuePlacementsProgram(
      left.companies.map((c) => ({ companyId: c.id, memberId: actor.id })),
    )
  }
  for (const f of untagged) yield* restampUntaggedProgram(f.entityId, f.spaceId)
  for (const result of valuesWritten) yield* afterValuesWrite(result)
  for (const { documentId, after } of refiled) {
    // Filed on a record after arrival: the same suggestion intake makes.
    if (after.proposeNewer) yield* proposeNewerVersionProgram(documentId)
    if (after.lowered.length > 0)
      yield* Effect.promise(() => enqueueRestamp(after.lowered))
  }
  // A chain's ask step may wait on this card, or on one the accept closed
  // beside it; a partial accept leaves the card open.
  yield* chainCardDecidedProgram(accepted.suggestion)
  yield* wakeRunsOnCardsProgram(closedAlongside)
  return accepted
})

// ---------- bulk accept ----------

/**
 * One item of a batch: one field of a suggestion, or — for a kind that is
 * not a patch — the whole suggestion, when `slug` is absent.
 */
export type BatchOutcome =
  | { suggestionId: string; slug?: string; ok: true }
  | { suggestionId: string; slug?: string; ok: false; message: string }

type BatchItem = { suggestionId: string; slug?: string }

/**
 * Accept each item through `acceptProgram`, one at a time, each in its own
 * transaction.
 *
 * **Never one transaction around the batch.** A partial accept is a real
 * outcome: one refused field must neither roll back the others nor abort
 * the ones after it. Sequential because two items are often fields of one
 * row and would queue on its lock anyway.
 */
const acceptEach = Effect.fn('acceptEach')(function* (
  items: ReadonlyArray<BatchItem>,
  actor: Decider,
): Effect.fn.Return<Array<BatchOutcome>> {
  return yield* Effect.forEach(items, (item) =>
    Effect.result(
      acceptProgram(
        item.suggestionId,
        actor,
        item.slug === undefined ? undefined : [item.slug],
      ),
    ).pipe(
      Effect.map((r): BatchOutcome => {
        const base: BatchItem =
          item.slug === undefined
            ? { suggestionId: item.suggestionId }
            : { suggestionId: item.suggestionId, slug: item.slug }
        return r._tag === 'Success'
          ? { ...base, ok: true }
          : { ...base, ok: false, message: suggestionMessage(r.failure) }
      }),
    ),
  )
})

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: asFailure })

/**
 * "Accept all on this record": every open suggestion on it but a
 * `supersedes`, a `ledger_event` or a `space_untag`, oldest first
 * (a later proposal for the same field lands last, and wins), field by
 * field for a patch — so one bad field is one failed item and the others
 * land. An identity is one item, accepted whole; a kind with no accept path
 * is one item, refused by name.
 */
export const acceptRecordProgram = Effect.fn('acceptRecordProgram')(
  function* (input: {
    entityId: string
    actorId: string
  }): Effect.fn.Return<Array<BatchOutcome>, SuggestionFailure> {
    const rows = yield* read(() =>
      db
        .select({
          id: suggestion.id,
          kind: suggestion.kind,
          payload: suggestion.payload,
        })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.entityId, input.entityId),
            eq(suggestion.status, 'open'),
            // Accepted one at a time, never in bulk: a wrong supersession
            // hides true facts from the AI, and a ledger event is an append
            // a person makes alone — a round cannot be voided. A removal
            // stands under its space, not on the record's card, so the
            // record's Accept all never takes a filing away.
            notInArray(suggestion.kind, [
              'supersedes',
              'ledger_event',
              'space_untag',
            ]),
          ),
        )
        .orderBy(asc(suggestion.createdAt), asc(suggestion.id)),
    )
    const items = rows.flatMap((r): Array<BatchItem> => {
      const slugs =
        r.kind === 'attribute_patch' ? Object.keys(jsonRecord(r.payload)) : []
      return slugs.length > 0
        ? slugs.map((slug) => ({ suggestionId: r.id, slug }))
        : [{ suggestionId: r.id }]
    })
    return yield* acceptEach(items, { type: 'user', id: input.actorId })
  },
)

/**
 * "Accept this column": one attribute across every open patch that
 * proposes it, whatever record it is on. Only that field of each row is
 * accepted; the row's other fields stay open for their own decision.
 *
 * `runId` narrows it to one run's suggestions — a column run's "Accept all"
 * in /inbox, which must not also accept the same attribute
 * proposed elsewhere by another run. A registry proposal (an empty patch
 * naming a wanted option) never matches: it proposes no value for the slug,
 * and accepting it would add nothing.
 */
export const acceptColumnProgram = Effect.fn('acceptColumnProgram')(
  function* (input: {
    attributeSlug: string
    actorId: string
    runId?: string
  }): Effect.fn.Return<Array<BatchOutcome>, SuggestionFailure> {
    const rows = yield* read(() =>
      db
        .select({ id: suggestion.id })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.status, 'open'),
            eq(suggestion.kind, 'attribute_patch'),
            sql`(${suggestion.payload} -> ${input.attributeSlug}) is not null`,
            input.runId === undefined
              ? undefined
              : eq(suggestion.runId, input.runId),
          ),
        )
        .orderBy(asc(suggestion.createdAt), asc(suggestion.id)),
    )
    return yield* acceptEach(
      rows.map((r) => ({ suggestionId: r.id, slug: input.attributeSlug })),
      { type: 'user', id: input.actorId },
    )
  },
)

/**
 * Reject a suggestion. A discovery card's reject is a dismissal too: the
 * (space, domain) row, written in the same transaction, refuses every later
 * card for the domain in that space.
 */
export const rejectProgram = Effect.fn('rejectProgram')(function* (
  id: string,
  actor: Decider,
): Effect.fn.Return<Suggestion, SuggestionFailure> {
  const rejected = yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const row = await close(tx, id, 'rejected', actor)
        // A personal offer does not exist for anyone but its person; the
        // throw rolls the close back.
        if (!decidesOffer(row, actor)) throw new SuggestionNotFound({ id })
        // A proposed space or split is an admin's to decide, either way.
        if (
          (row.kind === 'space_propose' || row.kind === 'space_split') &&
          !(await isAdmin(tx, actor.id))
        )
          throw invalid([{ slug: 'decided_by', message: ADMIN_DECIDES_SPACE }])
        const dismissal = dismissalOf(row)
        if (dismissal !== null)
          await tx
            .insert(spaceWatchDismissal)
            .values({ ...dismissal, dismissedBy: actor.id })
            .onConflictDoNothing()
        return row
      }),
    catch: asFailure,
  })
  yield* chainCardDecidedProgram(rejected)
  return rejected
})
