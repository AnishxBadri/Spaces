import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { chunk, document, entity, note } from '@spaces/db/schema'
import type { NotePayload } from '@spaces/core/ai/note'
import { QUEUES } from '@spaces/core/queue/names'
import { assembleProgram } from '@spaces/core/writes/context/assemble'
import { resolveRefsProgram } from '@spaces/core/writes/context/names'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { SimilarLaneLive } from './similar'
import { parseRef, ref } from '@spaces/core/context/ref'
import type { ContextItem } from '@spaces/core/context/types'
import { enqueue, jobsByKey } from '#/lib/queue'
import type { QueuedJob } from '#/lib/queue'
import { completeMessage, completeProgram } from './complete'
import type { CompleteFailure } from './complete'
import { inlineCitations } from './inline-citations'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { suggestionMessage } from './propose'
import type {
  Suggestion,
  SuggestionFailure,
} from '@spaces/core/writes/suggestions/propose'
import { providerFailure } from './providers/test-call'
import { callStep, suggestionOutputRef, withRun } from './run'
import type { RunScope } from './run'
import { excludeSensitiveProgram } from './route'
import { sensitivityFor } from './sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from './sensitivity-for'

/**
 * Summarize: the synthesize lane, landing as a `note` suggestion on the
 * record the button was pressed on. Only accepting it writes the note.
 *
 * - A document: its own chunks (page-labelled, else the text whole), then
 *   `assemble(document)` — the assembler never reaches the seed's own chunks.
 * - A record: `assemble(record)`. With none of its own notes or documents in
 *   the context it refuses before the model is called.
 * - Private notes are dropped: the note lands `shared`, and a teammate's
 *   accept must not publish what only the requester could read.
 * - Either sensitive (record or document) makes the call sensitive. Cited
 *   refs are rewritten into readable words; an uncarried ref is dropped.
 */

/** The assembler's budget for the neighbourhood of the thing summarized. */
export const SUMMARIZE_CONTEXT_CHARS = 24_000
/**
 * The whole request, system part and subject included. Large on purpose: the synthesize lane is
 * the frontier tier, and a diligence pack is the material it is for. What
 * does not fit is cut at the tail by `renderPrompt`, the document's later
 * pages first.
 */
export const SUMMARIZE_BUDGET_CHARS = 120_000

export class SummarizeRefused extends Schema.TaggedError<SummarizeRefused>()(
  'SummarizeRefused',
  { message: Schema.String },
) {}

export class SummarizeQueryFailed extends Schema.TaggedError<SummarizeQueryFailed>()(
  'SummarizeQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ai
}

export type SummarizeFailure =
  | SummarizeRefused
  | SummarizeQueryFailed
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new SummarizeQueryFailed({ cause }),
  })

/** The refusal an empty context gets, whichever scope it was. */
export const NOTHING_TO_SUMMARIZE = 'Nothing to summarize'

/**
 * The sentence a failed run leaves on its job — and so what the toast says.
 * A provider that answered with an error keeps its own words.
 */
export function summarizeMessage(failure: SummarizeFailure): string {
  switch (failure._tag) {
    case 'SummarizeRefused':
      return failure.message
    case 'SummarizeQueryFailed':
      return 'Could not read what to summarize'
    case 'SensitivityReadFailed':
      return 'Could not read the record’s sensitivity'
    case 'SensitivityEntityNotFound':
      return 'The record or document no longer exists'
    case 'ProviderCallFailed':
      return `${completeMessage(failure)}: ${providerFailure(failure.cause).message}`
    case 'SuggestionNotFound':
    case 'SuggestionNotOpen':
    case 'UnsupportedSuggestionKind':
    case 'SuggestionInvalid':
    case 'EntityNotFound':
    case 'SuggestionWriteFailed':
      return suggestionMessage(failure)
    default:
      return completeMessage(failure)
  }
}

export type SummarizeInput = {
  /** The record the button was pressed on — where the suggestion sits. */
  recordId: string
  /** A document to summarize, or null to summarize the record itself. */
  documentId: string | null
  /** Who pressed Summarize — `ai_usage.caller`, and whose context is read. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  /** ISO 8601; defaults to now. */
  asOf?: string
  jobRunId?: string
  /**
   * The run this summary is a step of — "Read deck and summarize" hands its
   * run here. Absent, Summarize opens and closes its own one-step run.
   */
  runId?: string
}

type Source = { id: string; name: string; what: string }

/**
 * A document's own text as context items, one per chunk, page-labelled.
 * Also the key-terms reader's context.
 */
export const documentItems = Effect.fn('summarize.documentItems')(function* (
  documentId: string,
  label: string,
  extractedText: string | null,
  at: string,
): Effect.fn.Return<Array<ContextItem>, SummarizeQueryFailed> {
  const chunks = yield* query(() =>
    db
      .select({ idx: chunk.idx, text: chunk.text, page: chunk.page })
      .from(chunk)
      .where(
        and(eq(chunk.entityId, documentId), eq(chunk.sourceKind, 'document')),
      )
      .orderBy(asc(chunk.idx)),
  )
  if (chunks.length > 0)
    return chunks.map((c) => ({
      ref: ref.doc(documentId, c.idx),
      kind: 'doc_chunk',
      text: `${label} ${where(c.page, c.idx)}: ${c.text}`,
      entityIds: [documentId],
      at,
    }))
  // Not chunked yet: the text whole, as chunk 0 — the grammar has no bare
  // document ref, and a citation of it still names the document.
  const text = extractedText?.trim() ?? ''
  if (text === '') return []
  return [
    {
      ref: ref.doc(documentId, 0),
      kind: 'doc_chunk',
      text: `${label}: ${text}`,
      entityIds: [documentId],
      at,
    },
  ]
})

/** Where in a document a chunk sits: its page when known, else its part. */
const where = (page: number | null, idx: number): string =>
  page === null ? `part ${String(idx + 1)}` : `p.${String(page)}`

/** Ask's citation of a whole record, `record:<entity id>`. */
const RECORD_REF = 'record:'

/** The cited entity, aliased `e` because `canReadNoteSql` reads `e`. */
const readEntity = alias(entity, 'e')

/**
 * The words each ref becomes in the body. A document chunk is its filename
 * and page ("DD pack.pdf, p.4") — the page, not the ref's chunk index,
 * because a person checks a citation against the PDF. Ask's `record:<id>`,
 * outside the ref grammar, is the record's name. Everything else is
 * `resolveRefsProgram`'s label; a missing target gets none, and is dropped.
 * The key-terms table's citation column reads the same words.
 * - A ref whose named entity `reader` may not read (`canReadNoteSql`: a
 *   private note, memo, email body or document) gets no label either, so a
 *   cited id never turns into its title. Every other kind is workspace-wide.
 */
export const citationLabels = Effect.fn('summarize.citationLabels')(function* (
  reader: { id: string },
  refs: ReadonlyArray<string>,
): Effect.fn.Return<Map<string, string>, SummarizeQueryFailed> {
  const labels = new Map<string, string>()
  const docs = new Map<string, Array<number>>()
  const records = new Map<string, string>()
  const rest: Array<string> = []
  for (const r of refs) {
    const p = parseRef(r)
    if (p?.kind === 'doc')
      docs.set(p.entityId, [...(docs.get(p.entityId) ?? []), p.idx])
    else if (r.startsWith(RECORD_REF) && r.length > RECORD_REF.length)
      records.set(r, r.slice(RECORD_REF.length))
    else rest.push(r)
  }
  if (records.size > 0)
    for (const e of yield* query(() =>
      db
        .select({ id: entity.id, name: entity.canonicalName })
        .from(entity)
        .where(inArray(entity.id, [...new Set(records.values())])),
    ))
      for (const [r, id] of records) if (id === e.id) labels.set(r, e.name)
  if (docs.size > 0) {
    const ids = [...docs.keys()]
    const names = yield* query(() =>
      db
        .select({
          id: entity.id,
          name: entity.canonicalName,
          filename: document.filename,
        })
        .from(entity)
        .leftJoin(document, eq(document.entityId, entity.id))
        .where(inArray(entity.id, ids)),
    )
    const pages = yield* query(() =>
      db
        .select({ id: chunk.entityId, idx: chunk.idx, page: chunk.page })
        .from(chunk)
        .where(
          and(inArray(chunk.entityId, ids), eq(chunk.sourceKind, 'document')),
        ),
    )
    for (const [id, idxs] of docs) {
      const n = names.find((x) => x.id === id)
      if (n === undefined) continue
      const label = n.filename ?? n.name
      for (const idx of idxs) {
        const page = pages.find((p) => p.id === id && p.idx === idx)
        labels.set(
          ref.doc(id, idx),
          page === undefined && idx === 0
            ? label
            : `${label}, ${where(page?.page ?? null, idx)}`,
        )
      }
    }
  }
  const resolved = yield* resolveRefsProgram(rest).pipe(
    Effect.mapError((cause) => new SummarizeQueryFailed({ cause })),
  )
  for (const r of resolved) if (!r.missing) labels.set(r.ref, r.label)

  // The entity each label names: the document, or where the resolver landed
  // the ref (a merged loser's survivor, a mandate's note).
  const named = new Map<string, string>()
  for (const r of refs) {
    const p = parseRef(r)
    if (p?.kind === 'doc') named.set(r, p.entityId)
  }
  for (const [r, id] of records) named.set(r, id)
  for (const r of resolved)
    if (r.entityId !== null) named.set(r.ref, r.entityId)
  const ids = [...new Set(named.values())]
  if (ids.length === 0) return labels
  const readable = new Set(
    (yield* query(() =>
      db
        .select({ id: readEntity.id })
        .from(readEntity)
        .where(and(inArray(readEntity.id, ids), canReadNoteSql(reader.id))),
    )).map((r) => r.id),
  )
  for (const [r, id] of named) if (!readable.has(id)) labels.delete(r)
  return labels
})

/**
 * Drop every note and memo that is not `shared`. The assembler lets the
 * requester's own private notes through (`canRead`); the note this lands as
 * is shared, so they stay out.
 */
export const sharedOnly = Effect.fn('summarize.sharedOnly')(function* (
  items: ReadonlyArray<ContextItem>,
): Effect.fn.Return<Array<ContextItem>, SummarizeQueryFailed> {
  const noteIds = new Set<string>()
  for (const i of items) {
    const p = parseRef(i.ref)
    if (p?.kind === 'note' || p?.kind === 'memo') noteIds.add(p.entityId)
  }
  if (noteIds.size === 0) return [...items]
  const rows = yield* query(() =>
    db
      .select({ id: note.entityId, visibility: note.visibility })
      .from(note)
      .where(inArray(note.entityId, [...noteIds])),
  )
  const privateIds = new Set(
    rows.filter((r) => r.visibility !== 'shared').map((r) => r.id),
  )
  return items.filter((i) => {
    const p = parseRef(i.ref)
    return !(
      (p?.kind === 'note' || p?.kind === 'memo') &&
      privateIds.has(p.entityId)
    )
  })
})

const INSTRUCTIONS = [
  "Summarize what the last line names for the team's notes, in markdown.",
  'Use only what the context states; never add a fact from elsewhere, and say plainly where the material is silent on something that matters.',
  'Open with a short overview paragraph, then `## ` sections with `- ` bullet points for the substance — whichever of business, market, traction, team, terms and risks the material covers.',
  'Cite every claim inline, right after it, with the bracketed ref of the context item it came from, exactly as written — for example [doc:<id>#3]. Several refs share one bracket, separated by commas.',
  'Do not write a title line, and do not wrap the answer in a code fence.',
].join('\n')

const SUBJECT = (source: Source) => `Summarize ${source.what}.`

export const summarizeProgram = Effect.fn('summarize')(function* (
  input: SummarizeInput,
): Effect.fn.Return<Suggestion, SummarizeFailure> {
  return yield* withRun(
    input.runId,
    {
      task: 'Summarize',
      entityId: input.recordId,
      startedBy: { type: 'user', id: input.userId },
    },
    (run) => summarizeInRun(input, run),
    summarizeMessage,
  )
})

const summarizeInRun = Effect.fn('summarize.inRun')(function* (
  input: SummarizeInput,
  run: RunScope,
): Effect.fn.Return<Suggestion, SummarizeFailure> {
  const record = (yield* query(() =>
    db
      .select({
        id: entity.id,
        kind: entity.kind,
        name: entity.canonicalName,
        mergedIntoId: entity.mergedIntoId,
      })
      .from(entity)
      .where(eq(entity.id, input.recordId)),
  )).at(0)
  if (!record || record.mergedIntoId !== null)
    return yield* new SummarizeRefused({ message: 'That record is gone' })

  const asOf = input.asOf ?? new Date().toISOString()
  const user = { id: input.userId }
  // Sensitivity first: the route it picks decides whether a neighbour's
  // sensitive chunks may enter the context.
  const recordSensitivity = yield* sensitivityFor(record.id)
  const docSensitivity =
    input.documentId === null ? null : yield* sensitivityFor(input.documentId)
  const sensitive =
    docSensitivity?.sensitivity === 'sensitive'
      ? docSensitivity
      : recordSensitivity
  const excludeSensitive = yield* excludeSensitiveProgram(
    'synthesize',
    sensitive.sensitivity,
  )
  let source: Source
  let items: Array<ContextItem>

  if (input.documentId !== null) {
    const documentId = input.documentId
    const doc = (yield* query(() =>
      db
        .select({
          filename: document.filename,
          status: document.extractionStatus,
          text: document.extractedText,
          createdAt: document.createdAt,
          name: entity.canonicalName,
        })
        .from(document)
        .innerJoin(entity, eq(entity.id, document.entityId))
        .where(eq(document.entityId, documentId)),
    )).at(0)
    if (!doc)
      return yield* new SummarizeRefused({ message: 'That document is gone' })
    if (doc.status !== 'done')
      return yield* new SummarizeRefused({
        message: 'The document’s text is not extracted yet',
      })
    const filename = doc.filename ?? doc.name
    source = {
      id: documentId,
      name: filename,
      what: `the document "${filename}"`,
    }
    const own = yield* documentItems(
      documentId,
      filename,
      doc.text,
      doc.createdAt.toISOString(),
    )
    if (own.length === 0)
      return yield* new SummarizeRefused({
        message: `${NOTHING_TO_SUMMARIZE}: ${filename} has no text`,
      })
    const around = yield* assembleProgram(
      { entityId: documentId },
      {
        user,
        audience: 'shared',
        asOf,
        budgetChars: SUMMARIZE_CONTEXT_CHARS,
        excludeSensitive,
      },
    ).pipe(
      Effect.provide(SimilarLaneLive),
      Effect.mapError((cause) => new SummarizeQueryFailed({ cause })),
    )
    items = [...own, ...around.items]
  } else {
    source = {
      id: record.id,
      name: record.name,
      what: `what the notes and documents on the ${record.kind} "${record.name}" say`,
    }
    const assembled = yield* assembleProgram(
      { entityId: record.id },
      {
        user,
        audience: 'shared',
        asOf,
        budgetChars: SUMMARIZE_CONTEXT_CHARS,
        excludeSensitive,
      },
    ).pipe(
      Effect.provide(SimilarLaneLive),
      Effect.mapError((cause) => new SummarizeQueryFailed({ cause })),
    )
    items = [...assembled.items]
  }

  items = yield* sharedOnly(items)
  if (input.documentId === null) {
    // The record's own notes, memos and documents — reached from it, not
    // from a space it sits in (a space memo's first entity is the space).
    const substance = items.filter(
      (i) =>
        (i.kind === 'note' || i.kind === 'memo' || i.kind === 'doc_chunk') &&
        i.entityIds[0] === record.id,
    )
    if (substance.length === 0)
      return yield* new SummarizeRefused({
        message: `${NOTHING_TO_SUMMARIZE}: ${record.name} has no notes and no documents`,
      })
  }

  const runId = yield* run.id
  const answered = yield* completeProgram('synthesize', items, undefined, {
    caller: { type: 'user', id: input.userId },
    sensitivity: sensitive.sensitivity,
    ...(sensitive.sensitivity === 'sensitive' ? { via: sensitive.via } : {}),
    budgetChars: SUMMARIZE_BUDGET_CHARS,
    instructions: INSTRUCTIONS,
    subject: SUBJECT(source),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
    runId,
  })
  const text =
    answered.output.kind === 'text' ? answered.output.text.trim() : ''
  const inputRefs = items.map((i) => i.ref)
  if (text === '') {
    // The call was made and paid for: the step stands, with nothing out.
    yield* run.step(
      callStep('synthesize', inputRefs, answered, null, input.jobRunId),
    )
    return yield* new SummarizeRefused({
      message: 'The model answered with an empty summary',
    })
  }

  const labels = yield* citationLabels({ id: input.userId }, [
    ...new Set(items.map((i) => i.ref)),
  ])
  const { markdown, cited } = inlineCitations(text, labels)
  const payload: NotePayload = {
    title: `Summary: ${source.name}`.slice(0, 300),
    markdown,
    sourceId: source.id,
  }
  const proposed = yield* proposeProgram({
    entityId: record.id,
    kind: 'note',
    payload,
    rationale: [
      `Summarized ${source.what} on the synthesize lane, from ${String(items.length)} context item${items.length === 1 ? '' : 's'}; ${String(cited.length)} cited inline.`,
      `Accepting writes a shared note filed under ${record.name}, derived from ${source.name}.`,
    ].join('\n'),
    refs: cited,
    runId,
    proposedBy: { type: 'user', id: input.userId },
  })
  yield* run.step(
    callStep(
      'synthesize',
      inputRefs,
      answered,
      suggestionOutputRef(proposed.id),
      input.jobRunId,
    ),
  )
  return proposed
})

// ---------- trigger + status (the Summarize buttons' two server fns) ----------

/** One job per (record, source): the key pg-boss refuses a second press on. */
export const summarizeKey = (recordId: string, sourceId: string): string =>
  `${recordId}:${sourceId}`

export type SummarizeEnqueued =
  | { status: 'queued' }
  | { status: 'already-summarizing' }
  | { status: 'queue-unavailable' }

const inFlight = (j: QueuedJob): boolean =>
  j.state === 'created' || j.state === 'retry' || j.state === 'active'

/**
 * Press Summarize: one job on an `exclusive` queue keyed on the record and
 * the source. A frontier synthesize call is too long for a request, and
 * pg-boss, not a table, refuses the second press. The checks here are the
 * cheap ones; the empty-context refusal needs the assembler and is the job's.
 */
export const enqueueSummarizeProgram = Effect.fn('enqueueSummarize')(
  function* (input: {
    recordId: string
    documentId: string | null
    userId: string
  }): Effect.fn.Return<
    SummarizeEnqueued,
    SummarizeRefused | SummarizeQueryFailed
  > {
    const record = (yield* query(() =>
      db
        .select({ mergedIntoId: entity.mergedIntoId })
        .from(entity)
        .where(eq(entity.id, input.recordId)),
    )).at(0)
    if (!record || record.mergedIntoId !== null)
      return yield* new SummarizeRefused({ message: 'That record is gone' })
    if (input.documentId !== null) {
      const documentId = input.documentId
      const doc = (yield* query(() =>
        db
          .select({ status: document.extractionStatus })
          .from(document)
          .where(eq(document.entityId, documentId)),
      )).at(0)
      if (!doc)
        return yield* new SummarizeRefused({ message: 'That document is gone' })
      if (doc.status !== 'done')
        return yield* new SummarizeRefused({
          message: 'Only a document whose text is extracted can be summarized',
        })
    }
    const key = summarizeKey(input.recordId, input.documentId ?? input.recordId)
    const jobId = yield* query(() =>
      enqueue(
        QUEUES.summarize,
        {
          recordId: input.recordId,
          documentId: input.documentId,
          userId: input.userId,
        },
        { singletonKey: key },
      ),
    )
    if (jobId !== null) return { status: 'queued' }
    const jobs = yield* query(() => jobsByKey(QUEUES.summarize, key))
    return jobs !== null && jobs.some(inFlight)
      ? { status: 'already-summarizing' }
      : { status: 'queue-unavailable' }
  },
)

export type SummarizeStatus =
  | { state: 'idle' }
  | { state: 'summarizing' }
  | { state: 'done'; at: string }
  | { state: 'failed'; message: string; at: string }

/** The wrapper's `JobOutcome.reason`, read off a settled job's output. */
function reasonOf(output: object | null): string | null {
  if (output === null) return null
  const reason: unknown = Reflect.get(output, 'reason')
  return typeof reason === 'string' && reason !== '' ? reason : null
}

/** The latest job for one key, as a button reads it. */
export function summarizeStatusOf(
  jobs: ReadonlyArray<QueuedJob>,
): SummarizeStatus {
  const latest = [...jobs]
    .sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime())
    .at(0)
  if (latest === undefined) return { state: 'idle' }
  if (inFlight(latest)) return { state: 'summarizing' }
  const at = latest.createdOn.toISOString()
  if (latest.state === 'completed') return { state: 'done', at }
  return {
    state: 'failed',
    message: reasonOf(latest.output) ?? 'Could not summarize',
    at,
  }
}

/** Where each source's latest summary on this record stands, by source id. */
export const summarizeStatusProgram = Effect.fn('summarizeStatus')(function* (
  recordId: string,
  sourceIds: ReadonlyArray<string>,
): Effect.fn.Return<Record<string, SummarizeStatus>, SummarizeQueryFailed> {
  const out: Record<string, SummarizeStatus> = {}
  for (const id of sourceIds) {
    const jobs = yield* query(() =>
      jobsByKey(QUEUES.summarize, summarizeKey(recordId, id)),
    )
    out[id] = jobs === null ? { state: 'idle' } : summarizeStatusOf(jobs)
  }
  return out
})
