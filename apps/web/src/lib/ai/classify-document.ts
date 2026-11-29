import { Effect, Option, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { document, documentKind, entity, suggestion } from '@spaces/db/schema'
import { DOCUMENT_KIND_LABELS } from '@spaces/core/documents'
import type { DocumentKindPayload } from '@spaces/core/ai/document-kind'
import { JSON_SCHEMA_DRAFT } from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { ref } from '@spaces/core/context/ref'
import { between, finite } from '@spaces/core/attributes/registry'
import { completeMessage, completeProgram } from './complete'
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

const isOption = (k: string): k is ClassifiableKind =>
  CLASSIFY_OPTIONS.some((o) => o === k)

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

/** The answer's shape, read leniently: the options are checked after. */
const answerSchema = Schema.decodeUnknownOption(
  Schema.Struct({
    kinds: Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        confidence: Schema.optional(Schema.Number.check(finite, between(0, 1))),
      }),
    ),
    reason: Schema.optional(Schema.String),
  }),
)

/** The model's answer, read leniently; null when it is in no shape to be read. */
export function readKindsAnswer(output: unknown) {
  return Option.getOrNull(answerSchema(output))
}

function outputSchema(): JsonSchema {
  return {
    $schema: JSON_SCHEMA_DRAFT,
    title: 'document kind',
    type: 'object',
    properties: {
      kinds: {
        type: 'array',
        description: 'Most likely first; one to three.',
        minItems: 1,
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: [...CLASSIFY_OPTIONS] },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
          },
          required: ['kind', 'confidence'],
          additionalProperties: false,
        },
      },
      reason: {
        type: 'string',
        description: 'One sentence: what in the text gave it away.',
      },
    },
    required: ['kinds', 'reason'],
    additionalProperties: false,
  }
}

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
  const answered = yield* completeProgram(
    'classify',
    [
      {
        ref: ref.doc(documentId, 0),
        kind: 'doc_chunk',
        text: `${filename}: ${head}`,
        entityIds: [documentId],
        at: doc.createdAt.toISOString(),
      },
    ],
    outputSchema(),
    {
      // Nobody pressed anything: the lane runs off the extraction, as the
      // workspace, on the workspace's key.
      caller: { type: 'system' },
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
      budgetChars: CLASSIFY_BUDGET_CHARS,
      instructions: INSTRUCTIONS,
      subject: SUBJECT(filename),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      runId,
    },
  )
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

  const parsed = readKindsAnswer(
    answered.output.kind === 'object' ? answered.output.object : undefined,
  )
  const answers = parsed?.kinds ?? []
  const dropped: Array<string> = []
  let pick: DocumentKindPayload | null = null
  for (const a of answers) {
    if (!isOption(a.kind)) {
      dropped.push(a.kind)
      continue
    }
    pick ??=
      a.confidence === undefined
        ? { kind: a.kind }
        : { kind: a.kind, confidence: a.confidence }
  }
  const droppedLine =
    dropped.length === 0
      ? null
      : `Dropped ${dropped.map((d) => JSON.stringify(d)).join(', ')}: not one of ${CLASSIFY_OPTIONS.join(', ')}.`

  if (pick === null) {
    yield* step(null)
    return {
      status: 'skipped',
      reason: [
        parsed !== null
          ? 'The model named no kind it may propose'
          : 'The model answered in no shape a kind can be read from',
        droppedLine,
      ]
        .filter((l) => l !== null)
        .join('. '),
    }
  }

  const reason = parsed?.reason?.trim()
  const rationale = [
    `Read from the first ${String(head.length)} characters of ${filename}: this looks like ${articled(DOCUMENT_KIND_LABELS[pick.kind])}.`,
    reason === undefined || reason === '' ? null : reason,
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
