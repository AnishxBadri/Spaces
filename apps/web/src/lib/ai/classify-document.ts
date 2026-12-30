import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { document, documentKind, entity, suggestion } from '@spaces/db/schema'
import { DOCUMENT_KIND_LABELS } from '@spaces/core/documents'
import type { DocumentKindPayload } from '@spaces/core/ai/document-kind'
import { ref } from '@spaces/core/context/ref'
import { completeMessage } from './complete'
import { decideProgram } from './decide'
import { decision } from '@spaces/core/ai/decision'
import { callStep, suggestionOutputRef, withRun } from './run'
import type { RunScope } from './run'
import type { CompleteFailure } from './complete'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { suggestionMessage } from './propose'
import type {
  Suggestion,
  SuggestionFailure,
} from '@spaces/core/writes/suggestions/propose'
import { providerFailure } from './providers/test-call'
import { sensitivityFor } from './sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from './sensitivity-for'

/**
 * Kind classify: a document still `other` after extraction gets at most one
 * `suggestion(kind: 'document_kind')`. Never a value — accepting it writes
 * `document.kind` (`acceptProgram`).
 * - Options are `documentKind.enumValues` minus `other`; an answer outside
 *   them is dropped and named in the rationale, and if none is left no
 *   suggestion is written and the run ends without raising.
 * - Never competes with `guessDocumentKind` or a bound folder: a document
 *   that arrived with a kind is skipped here and at `onDocumentExtracted`.
 * - Never chains: accepting `deck` shows Read deck; a person presses it.
 * - One classification per document, ever: an existing `document_kind`
 *   suggestion in any status (rejected included) is the answer.
 */

/** The head of the extracted text the model reads. A kind is on page one. */
export const CLASSIFY_HEAD_CHARS = 4_000
export const CLASSIFY_BUDGET_CHARS = 6_000

type SchemaKind = (typeof documentKind.enumValues)[number]
type ClassifiableKind = Exclude<SchemaKind, 'other'>

const classifiable = (k: SchemaKind): k is ClassifiableKind => k !== 'other'

/** What the model may answer: the schema's kinds, `other` removed. */
export const CLASSIFY_OPTIONS: ReadonlyArray<ClassifiableKind> =
  documentKind.enumValues.filter(classifiable)

export class ClassifyQueryFailed extends Schema.TaggedError<ClassifyQueryFailed>()(
  'ClassifyQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ai
}

export type ClassifyFailure =
  | ClassifyQueryFailed
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ClassifyQueryFailed({ cause }),
  })

/** The sentence a failed run leaves on its job. */
export function classifyMessage(failure: ClassifyFailure): string {
  switch (failure._tag) {
    case 'ClassifyQueryFailed':
      return 'Could not read the document'
    case 'SensitivityReadFailed':
      return 'Could not read the document’s sensitivity'
    case 'SensitivityEntityNotFound':
      return 'That document is gone'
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

export type ClassifyInput = {
  documentId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  jobRunId?: string
  /** A run this is a step of; absent, it opens its own. */
  runId?: string
}

export type ClassifyResult =
  | { status: 'proposed'; suggestion: Suggestion }
  | { status: 'skipped'; reason: string }

/** One to three kinds, most likely first; the first one left is proposed. */
const KINDS = decision.anyOf(CLASSIFY_OPTIONS, { min: 1, max: 3 })

const INSTRUCTIONS = [
  'Classify the document named last by what kind of document it is.',
  `Choose from: ${CLASSIFY_OPTIONS.map((k) => `${k} (${DOCUMENT_KIND_LABELS[k]})`).join(', ')}.`,
  'List one to three kinds, most likely first, each with a confidence between 0 and 1, and give a one-sentence reason.',
].join('\n')

const SUBJECT = (filename: string) => `The document is "${filename}".`

export const classifyDocumentProgram = Effect.fn('classifyDocument')(function* (
  input: ClassifyInput,
): Effect.fn.Return<ClassifyResult, ClassifyFailure> {
  // Opened lazily, at the call: a skip before it — the usual answer, since
  // this runs off every extraction — leaves no run behind.
  return yield* withRun(
    input.runId,
    {
      task: 'Classify document',
      entityId: input.documentId,
      startedBy: { type: 'system' },
    },
    (run) => classifyInRun(input, run),
    classifyMessage,
  )
})

const classifyInRun = Effect.fn('classifyDocument.inRun')(function* (
  input: ClassifyInput,
  run: RunScope,
): Effect.fn.Return<ClassifyResult, ClassifyFailure> {
  const { documentId } = input
  const doc = (yield* query(() =>
    db
      .select({
        filename: document.filename,
        kind: document.kind,
        status: document.extractionStatus,
        text: document.extractedText,
        createdAt: document.createdAt,
        name: entity.canonicalName,
      })
      .from(document)
      .innerJoin(entity, eq(entity.id, document.entityId))
      .where(eq(document.entityId, documentId)),
  )).at(0)
  if (!doc) return { status: 'skipped', reason: 'That document is gone' }
  if (doc.kind !== 'other')
    return {
      status: 'skipped',
      reason: `Already kinded ${doc.kind}; only a document at other is classified`,
    }
  const head = doc.text?.trim().slice(0, CLASSIFY_HEAD_CHARS) ?? ''
  if (doc.status !== 'done' || head === '')
    return { status: 'skipped', reason: 'The document has no extracted text' }

  const asked = yield* query(() =>
    db
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.entityId, documentId),
          eq(suggestion.kind, 'document_kind'),
        ),
      )
      .limit(1),
  )
  const prior = asked.at(0)
  if (prior)
    return {
      status: 'skipped',
      reason: `Already classified once (${prior.status}); never proposed twice`,
    }

  const filename = doc.filename ?? doc.name
  const sensitivity = yield* sensitivityFor(documentId)
  const runId = yield* run.id
  const decided = yield* decideProgram(SUBJECT(filename), KINDS, {
    items: [
      {
        ref: ref.doc(documentId, 0),
        kind: 'doc_chunk',
        text: `${filename}: ${head}`,
        entityIds: [documentId],
        at: doc.createdAt.toISOString(),
      },
    ],
    // Nobody pressed anything: the lane runs off the extraction, as the
    // workspace, on the workspace's key.
    caller: { type: 'system' },
    sensitivity: sensitivity.sensitivity,
    ...(sensitivity.sensitivity === 'sensitive'
      ? { via: sensitivity.via }
      : {}),
    budgetChars: CLASSIFY_BUDGET_CHARS,
    instructions: INSTRUCTIONS,
    withReason: true,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
    runId,
  })
  const answered = decided.call
  const step = (outputRef: string | null) =>
    run.step(
      callStep(
        'classify',
        [ref.doc(documentId, 0)],
        answered,
        outputRef,
        input.jobRunId,
      ),
    )

  const first = decided.answer.at(0)
  const pick: DocumentKindPayload | null =
    first === undefined
      ? null
      : first.confidence === undefined
        ? { kind: first.pick }
        : { kind: first.pick, confidence: first.confidence }
  const dropped = decided.dropped
    .filter((d) => d.why === 'off-list')
    .map((d) => d.value)
  const droppedLine =
    dropped.length === 0
      ? null
      : `Dropped ${dropped.map((d) => JSON.stringify(d)).join(', ')}: not one of ${CLASSIFY_OPTIONS.join(', ')}.`

  if (pick === null) {
    yield* step(null)
    return {
      status: 'skipped',
      reason: [
        decided.readable
          ? 'The model named no kind it may propose'
          : 'The model answered in no shape a kind can be read from',
        droppedLine,
      ]
        .filter((l) => l !== null)
        .join('. '),
    }
  }

  const reason = decided.reason
  const rationale = [
    `Read from the first ${String(head.length)} characters of ${filename}: this looks like ${articled(DOCUMENT_KIND_LABELS[pick.kind])}.`,
    reason ?? null,
    droppedLine,
    'Accepting sets the document’s kind; nothing else runs.',
  ]
    .filter((l) => l !== null)
    .join('\n')

  const proposed = yield* proposeProgram({
    entityId: documentId,
    kind: 'document_kind',
    payload: pick,
    rationale,
    refs: [ref.doc(documentId, 0)],
    runId,
    proposedBy: { type: 'system' },
  })
  yield* step(suggestionOutputRef(proposed.id))
  return { status: 'proposed', suggestion: proposed }
})

/** "a cap table", "an article" — the label, lowercased, with its article. */
function articled(label: string): string {
  const word = label.toLowerCase()
  return /^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`
}
