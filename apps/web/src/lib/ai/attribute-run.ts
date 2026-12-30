import { Effect, Option, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { entity, suggestion } from '@spaces/db/schema'
import {
  AI_MODE_LABEL,
  aiDecisionType,
  readAiConfig,
  readOptionProposals,
  renderAiPrompt,
} from '@spaces/core/ai/attribute-ai'
import type {
  AiAttributeConfig,
  AiDecisionType,
} from '@spaces/core/ai/attribute-ai'
import {
  JSON_SCHEMA_DRAFT,
  schemaFor,
  validateProposal,
} from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { liveOptions } from '@spaces/core/attributes/options'
import { between, finite } from '@spaces/core/attributes/registry'
import type { AttributeDef } from '@spaces/core/attributes/registry'
import { QUEUES } from '@spaces/core/queue/names'
import { jsonRecord, plainRecord, readJson } from '@spaces/core/json'
import type { Json } from '@spaces/core/json'
import { enqueue, jobsByKey } from '#/lib/queue'
import type { QueuedJob } from '#/lib/queue'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import { recordRelationsProgram } from '@spaces/core/writes/read/relations'
import { SimilarLaneLive } from './similar'
import type { ContextItem } from '@spaces/core/context/types'
import { updateAttributeProgram } from '@spaces/core/writes/attributes/update'
import { completeMessage, completeProgram, laneTargetProgram } from './complete'
import type {
  CompleteFailure,
  CompleteOptions,
  CompleteResult,
  SensitiveRouteRefused,
} from './complete'
import { decideProgram } from './decide'
import type { DecideOptions, Decided } from './decide'
import { decision } from '@spaces/core/ai/decision'
import type { DecisionShape } from '@spaces/core/ai/decision'
import {
  proposeProgram,
  registryFor,
} from '@spaces/core/writes/suggestions/propose'
import { acceptProgram, suggestionMessage } from './propose'
import type {
  Suggestion,
  SuggestionFailure,
} from '@spaces/core/writes/suggestions/propose'
import { providerFailure } from './providers/test-call'
import { excludeSensitiveProgram } from './route'
import type { LaneNotRouted, RouteReadFailed } from './route'
import { callStep, suggestionOutputRef, withRun } from './run'
import type { RunScope } from './run'
import { sensitivityFor } from './sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from './sensitivity-for'

/**
 * AI attributes, one cell at a time. An attribute whose `options.ai` is set
 * (`AiAttributeConfig`) gets a trigger; a press enqueues one `attribute.run`
 * job for that (record, attribute).
 *
 * - AI proposes, a person accepts: the answer is an `attribute_patch`
 *   suggestion through `proposeProgram`, never a written value.
 * - The field's type picks the shape: one with options, yes or no, or a
 *   rating's steps runs as a decision over its own
 *   options (`decideProgram`), so it proposes one of them or nothing; any
 *   other is a creation, its schema `schemaFor` narrowed to the attribute.
 *   The context is `recordContextProgram` either way.
 * - A registry proposal for a new option, written before fields decided,
 *   still reads as proposed and still adds its option from Review.
 * - One open proposal per cell: a press on a "proposed" cell is refused, at
 *   the button and again in the job.
 */

/** The record's context the model reads beside the attribute's instructions. */
export const ATTRIBUTE_RUN_CONTEXT_CHARS = 10_000

export class AttributeRunRefused extends Schema.TaggedError<AttributeRunRefused>()(
  'AttributeRunRefused',
  { message: Schema.String },
) {}

export class AttributeRunQueryFailed extends Schema.TaggedError<AttributeRunQueryFailed>()(
  'AttributeRunQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ai
}

export type AttributeRunFailure =
  | AttributeRunRefused
  | AttributeRunQueryFailed
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new AttributeRunQueryFailed({ cause }),
  })

/** The sentence a refused press or a failed run is shown. */
export function attributeRunMessage(failure: AttributeRunFailure): string {
  switch (failure._tag) {
    case 'AttributeRunRefused':
      return failure.message
    case 'AttributeRunQueryFailed':
      return 'Could not read the record or its attribute'
    case 'SensitivityReadFailed':
      return 'Could not read the record’s sensitivity'
    case 'SensitivityEntityNotFound':
      return 'That record is gone'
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

// ---------- the cell ----------

type Cell = {
  record: {
    id: string
    name: string
    values: { [slug: string]: unknown }
  }
  def: AttributeDef
  registry: Array<AttributeDef>
  /** Both halves of each relationship as names, by slug — `{{team}}`. */
  related: Readonly<Record<string, string>>
  ai: AiAttributeConfig
}

const readCell = Effect.fn('attributeRun.cell')(function* (
  entityId: string,
  attributeId: string,
): Effect.fn.Return<Cell, AttributeRunRefused | AttributeRunQueryFailed> {
  const record = yield* query(() =>
    db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        values: entity.values,
        mergedIntoId: entity.mergedIntoId,
      })
      .from(entity)
      .where(eq(entity.id, entityId))
      .then((rows) => rows.at(0)),
  )
  if (!record)
    return yield* new AttributeRunRefused({ message: 'That record is gone' })
  if (record.mergedIntoId !== null)
    return yield* new AttributeRunRefused({
      message: 'That record was merged; run the cell on the record it became',
    })
  const registry = yield* Effect.tryPromise({
    try: () => registryFor(db, record.id),
    catch: () =>
      new AttributeRunRefused({ message: 'This record has no attributes' }),
  })
  const def = registry.find((d) => d.id === attributeId)
  if (!def || def.archived)
    return yield* new AttributeRunRefused({
      message: 'That attribute is not on this record',
    })
  const ai = readAiConfig(def)
  if (ai === null)
    return yield* new AttributeRunRefused({
      message: `${def.name} is not an AI attribute`,
    })
  const halves = yield* recordRelationsProgram(record.id).pipe(
    Effect.mapError((e) => new AttributeRunQueryFailed({ cause: e.cause })),
  )
  return {
    record: { id: record.id, name: record.name, values: record.values },
    def,
    registry,
    related: Object.fromEntries(
      halves.map((h) => [h.slug, h.items.map((i) => i.name).join(', ')]),
    ),
    ai,
  }
})

/** Does this suggestion name `slug` — as a value, or as a registry proposal? */
export function suggestionNames(
  row: { payload: Parameters<typeof jsonRecord>[0]; rationale: string | null },
  slug: string,
): boolean {
  return (
    slug in jsonRecord(row.payload) ||
    readOptionProposals(row.rationale).some((p) => p.slug === slug)
  )
}

const patchRows = (
  entityIds: ReadonlyArray<string>,
  status: 'open' | 'rejected',
) =>
  query(() =>
    entityIds.length === 0
      ? Promise.resolve([])
      : db
          .select({
            id: suggestion.id,
            entityId: suggestion.entityId,
            payload: suggestion.payload,
            rationale: suggestion.rationale,
            createdAt: suggestion.createdAt,
          })
          .from(suggestion)
          .where(
            and(
              inArray(suggestion.entityId, [...entityIds]),
              eq(suggestion.kind, 'attribute_patch'),
              eq(suggestion.status, status),
            ),
          ),
  )

const openFor = (entityId: string, slug: string) =>
  patchRows([entityId], 'open').pipe(
    Effect.map((rows) => rows.some((r) => suggestionNames(r, slug))),
  )

// ---------- the prompt ----------

/** A stored value as the prompt shows it: option labels, not ids. */
function displayValue(def: AttributeDef, raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const labelOf = (id: unknown) =>
    (def.options.options ?? []).find((o) => o.id === id)?.label ?? String(id)
  if (Array.isArray(raw))
    return raw.length === 0
      ? null
      : raw
          .map((v) =>
            def.type === 'multi_select'
              ? labelOf(v)
              : typeof v === 'string'
                ? v
                : JSON.stringify(v),
          )
          .join(', ')
  if (def.type === 'select' || def.type === 'status') return labelOf(raw)
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

/** The prompt as written, each `{{slug}}` kept as a name, never this row's value. */
function guidanceLines(ai: AiAttributeConfig): Array<string> {
  const variables = ai.variables ?? []
  const guidance = renderAiPrompt(
    ai.prompt,
    Object.fromEntries(variables.map((slug) => [slug, `{{${slug}}}`])),
  ).trim()
  if (guidance === '') return []
  return [
    `Instructions: ${guidance}`,
    ...(variables.length > 0
      ? [
          "Each {{slug}} in the instructions stands for the record's value listed under it last.",
        ]
      : []),
  ]
}

/**
 * A creation's fixed text — mode, its prompt as written and the answer's
 * form — so a column run over N rows sends one system part N times, byte for
 * byte. Nothing about the row is here: `subjectFor` carries it.
 */
function creationInstructions(cell: Pick<Cell, 'def' | 'ai'>): string {
  const { def, ai } = cell
  const lines =
    ai.mode === 'summarize'
      ? [
          `Write the field "${def.name}" for the record named last: a short summary of what the context says, in plain prose.`,
        ]
      : [
          `Answer for the record named last, as the field "${def.name}" (a ${def.type} value).`,
        ]
  lines.push(
    ...guidanceLines(ai),
    `Put the answer under "${def.slug}" as {value, refs, confidence} — refs are the [ref]s of the context items the answer rests on, confidence between 0 and 1 — and give a short reason. Omit "${def.slug}" when the context does not support an answer.`,
  )
  return lines.join('\n')
}

/** A decision's fixed text: the field, its options as the answer names them, the prompt. */
function decisionInstructions(
  cell: Pick<Cell, 'def' | 'ai'>,
  type: AiDecisionType,
): string {
  const { def, ai } = cell
  const lines: Array<string> = []
  switch (type) {
    case 'checkbox':
      lines.push(
        `Decide for the record named last whether the field "${def.name}" holds: true or false.`,
      )
      break
    case 'select':
    case 'status':
    case 'multi_select':
      lines.push(
        type === 'multi_select'
          ? `Classify the record named last for the field "${def.name}": pick every option that fits, most likely first, or none.`
          : `Classify the record named last for the field "${def.name}": pick the one option that fits best.`,
        'Options (id — label); answer with the id:',
        ...liveOptions(def).map((o) => `${o.id} — ${o.label}`),
      )
      break
    case 'rating':
      lines.push(
        `Rate the record named last for the field "${def.name}", from 1 to ${String(ratingMax(def))}.`,
      )
      break
  }
  lines.push(
    ...guidanceLines(ai),
    'Give a confidence between 0 and 1 and a one-line reason.',
  )
  return lines.join('\n')
}

const ratingMax = (def: Pick<AttributeDef, 'options'>) => def.options.max ?? 5

/** The row: its name and the values its prompt's `{{slug}}`s read. */
function subjectFor(cell: Cell): string {
  const { ai, record } = cell
  const lines = [`The record: "${record.name}"`]
  for (const slug of ai.variables ?? []) {
    const d = cell.registry.find((r) => r.slug === slug)
    const shown = Object.hasOwn(cell.related, slug)
      ? cell.related[slug]
      : d
        ? displayValue(d, record.values[slug])
        : null
    lines.push(`{{${slug}}}: ${shown ?? '(blank)'}`)
  }
  return lines.join('\n')
}

/** A creation's schema: `schemaFor` narrowed to the one attribute, plus the reason. */
function creationSchema(cell: Cell): JsonSchema {
  const field = schemaFor([cell.def]).properties?.[cell.def.slug]
  const properties: Record<string, JsonSchema> = {}
  if (field !== undefined) properties[cell.def.slug] = field
  properties.reason = {
    type: 'string',
    description: 'One or two sentences: what in the context gave the answer.',
  }
  return {
    $schema: JSON_SCHEMA_DRAFT,
    title: cell.def.name,
    type: 'object',
    properties,
    required: ['reason'],
    additionalProperties: false,
  }
}

const decodeRecord = Schema.decodeUnknownOption(plainRecord(Schema.Unknown))

const decodeNotes = Schema.decodeUnknownOption(
  Schema.Struct({ reason: Schema.optional(Schema.String) }),
)

const decodeField = Schema.decodeUnknownOption(
  Schema.Struct({
    value: Schema.Unknown,
    refs: Schema.optional(Schema.Array(Schema.String)),
    confidence: Schema.Number.check(finite, between(0, 1)),
  }),
)

/** The model's answer as a record keyed by field; null when it is not one. */
export function answerRecord(output: unknown) {
  return Option.getOrNull(decodeRecord(output))
}

/** The answer's reason, read leniently; null when malformed. */
export function answerNotes(answer: { readonly [k: string]: unknown }) {
  return Option.getOrNull(decodeNotes(answer))
}

/** One field's `{value, refs, confidence}` envelope; null when mangled. */
export function answerField(field: unknown) {
  return Option.getOrNull(decodeField(field))
}

// ---------- the run (worker) ----------

export type AttributeRunInput = {
  entityId: string
  attributeId: string
  /** Who pressed the cell — `ai_usage.caller`, and whose context is read. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  /** ISO 8601; defaults to now. */
  asOf?: string
  jobRunId?: string
  /**
   * The run this cell is one step of; a column run threads its one run
   * through every row. Absent, the press is its own one-step run, opened at
   * the model call and closed when the cell settles.
   */
  runId?: string
}

export type AttributeRunResult = {
  /** The value suggestion, when there is one. */
  suggestions: Array<Suggestion>
  /** Answers left out, each with why. */
  dropped: Array<string>
  /** Set when the run wrote nothing, with why. */
  skipped: string | null
}

/** What the Usage page lists a per-cell run as, before the attribute's name. */
export const ATTRIBUTE_RUN_TASK = 'AI attribute'

export const attributeRunProgram = Effect.fn('attributeRun')(function* (
  input: AttributeRunInput,
): Effect.fn.Return<AttributeRunResult, AttributeRunFailure> {
  const cell = yield* readCell(input.entityId, input.attributeId)
  return yield* withRun(
    input.runId,
    {
      task: `${ATTRIBUTE_RUN_TASK} · ${cell.def.name}`,
      entityId: cell.record.id,
      startedBy: { type: 'user', id: input.userId },
    },
    (run) => attributeRunInRun(input, cell, run),
    attributeRunMessage,
  )
})

/**
 * The cell inside its run: one lane call, so one step — written once the
 * answer is read, citing the value suggestion it produced (or nothing, when
 * the model found no answer; the call was made and paid for either way).
 */
const attributeRunInRun = Effect.fn('attributeRun.inRun')(function* (
  input: AttributeRunInput,
  cell: Cell,
  run: RunScope,
): Effect.fn.Return<AttributeRunResult, AttributeRunFailure> {
  const { def, ai, record } = cell
  // Checked again here: two presses can race past the button's check.
  if (yield* openFor(record.id, def.slug))
    return yield* new AttributeRunRefused({
      message: `${def.name} already has a proposal waiting in Review`,
    })

  const sensitivity = yield* sensitivityFor(record.id)
  const context = yield* recordContextProgram({
    entityId: record.id,
    user: { id: input.userId },
    audience: 'shared',
    asOf: input.asOf ?? new Date().toISOString(),
    budgetChars: ATTRIBUTE_RUN_CONTEXT_CHARS,
    excludeSensitive: yield* excludeSensitiveProgram(
      ai.lane,
      sensitivity.sensitivity,
    ),
  }).pipe(
    Effect.provide(SimilarLaneLive),
    Effect.mapError((cause) => new AttributeRunQueryFailed({ cause })),
  )
  const items: Array<ContextItem> = context.items.map((i) => ({
    ref: i.ref,
    kind: i.kind,
    text: i.text,
    entityIds: [record.id],
    at: i.at,
  }))
  const contextRefs = context.items.map((i) => i.ref)

  const subject = subjectFor(cell)
  const type = aiDecisionType(def.type)
  if (
    (type === 'select' || type === 'status' || type === 'multi_select') &&
    liveOptions(def).length === 0
  )
    // No call: there is nothing to pick from, so nothing is paid for.
    return {
      suggestions: [],
      dropped: [],
      skipped: `${def.name} has no options yet`,
    }
  const runId = yield* run.id
  const call: CellCall = {
    caller: { type: 'user', id: input.userId },
    sensitivity: sensitivity.sensitivity,
    ...(sensitivity.sensitivity === 'sensitive'
      ? { via: sensitivity.via }
      : {}),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
    runId,
  }
  const read =
    type === null
      ? yield* createCell(cell, items, contextRefs, subject, call)
      : yield* decideCell(cell, type, items, subject, call)
  const settle = (result: AttributeRunResult) => {
    const first = result.suggestions.at(0)
    return run
      .step(
        callStep(
          ai.lane,
          contextRefs,
          read.call,
          first === undefined ? null : suggestionOutputRef(first.id),
          input.jobRunId,
        ),
      )
      .pipe(Effect.as(result))
  }

  if (read.answer === null)
    return yield* settle({
      suggestions: [],
      dropped: [],
      skipped: `The model answered in no shape ${def.name} can be read from`,
    })
  const { reason, dropped } = read.answer
  let value = read.answer.value
  if (value === '' || value === null) value = undefined

  const droppedLine =
    dropped.length === 0 ? null : `Left out: ${dropped.join('; ')}.`
  const fieldRefs = read.answer.refs
  const refs = fieldRefs.length > 0 ? fieldRefs : contextRefs
  const suggestions: Array<Suggestion> = []

  if (value !== undefined) {
    const envelope = {
      value,
      refs: fieldRefs,
      confidence: read.answer.confidence,
    }
    const checked = validateProposal([def], { [def.slug]: envelope })
    const payload = readJson({ [def.slug]: envelope })
    if (!checked.ok || !payload.success)
      dropped.push(
        checked.ok
          ? `the answer for ${def.name} is not JSON`
          : checked.issues.map((i) => i.message).join('; '),
      )
    else
      suggestions.push(
        yield* proposeProgram({
          entityId: record.id,
          kind: 'attribute_patch',
          payload: payload.data,
          rationale: [
            `${def.name} (${AI_MODE_LABEL[ai.mode]}) for ${record.name}, read from the record's context.`,
            reason === '' ? null : reason,
            droppedLine,
            `Accepting writes ${def.name}; nothing else runs.`,
          ]
            .filter((l) => l !== null)
            .join('\n'),
          refs,
          runId,
          proposedBy: { type: 'user', id: input.userId },
        }),
      )
  }

  if (suggestions.length === 0)
    return yield* settle({
      suggestions,
      dropped,
      skipped: [
        `The model found no answer for ${def.name}`,
        dropped.length === 0 ? null : `Left out: ${dropped.join('; ')}.`,
      ]
        .filter((l) => l !== null)
        .join('. '),
    })
  return yield* settle({ suggestions, dropped, skipped: null })
})

/** What every cell's call carries, whichever shape it takes. */
type CellCall = Pick<
  CompleteOptions,
  'caller' | 'sensitivity' | 'via' | 'model' | 'jobRunId' | 'runId'
>

/** One cell's answer, read: null when it was in no shape to be read. */
type CellRead = {
  call: CompleteResult
  answer: {
    value: unknown
    /** The context refs the answer cited; a decision cites none. */
    refs: Array<string>
    confidence: number
    reason: string
    dropped: Array<string>
  } | null
}

/**
 * A text-like field written as a creation: the registry's schema narrowed
 * to the one attribute, its `{value, refs, confidence}` envelope read
 * leniently, so a mangled answer is one line, never a thrown run.
 */
const createCell = Effect.fn('attributeRun.create')(function* (
  cell: Cell,
  items: ReadonlyArray<ContextItem>,
  contextRefs: ReadonlyArray<string>,
  subject: string,
  call: CellCall,
): Effect.fn.Return<CellRead, AttributeRunFailure> {
  const { def, ai } = cell
  // A creation never runs on classify: every type a classify mode holds is
  // a decision. The narrowing keeps answer schemas off that lane.
  if (ai.lane === 'classify')
    return yield* new AttributeRunRefused({
      message: `${def.name} cannot be written by a model`,
    })
  const instructions = creationInstructions(cell)
  const answered = yield* completeProgram(
    ai.lane,
    items,
    creationSchema(cell),
    {
      ...call,
      budgetChars:
        ATTRIBUTE_RUN_CONTEXT_CHARS + instructions.length + subject.length + 2,
      instructions,
      subject,
    },
  )
  const raw = answerRecord(
    answered.output.kind === 'object' ? answered.output.object : undefined,
  )
  if (raw === null) return { call: answered, answer: null }
  const reason = answerNotes(raw)?.reason?.trim() ?? ''
  const dropped: Array<string> = []
  let value: unknown = undefined
  let refs: Array<string> = []
  let confidence = 0
  if (def.slug in raw) {
    const field = answerField(raw[def.slug])
    if (field === null)
      dropped.push(
        `the answer for ${def.name} was not {value, refs, confidence}`,
      )
    else {
      value = field.value
      confidence = field.confidence
      const known = new Set(contextRefs)
      const cited = field.refs ?? []
      refs = cited.filter((r) => known.has(r))
      if (refs.length < cited.length)
        dropped.push(
          `${String(cited.length - refs.length)} cited ref${cited.length - refs.length === 1 ? '' : 's'} not in the context`,
        )
    }
  }
  return {
    call: answered,
    answer: { value, refs, confidence, reason, dropped },
  }
})

/**
 * A field with options, yes or no, or steps, run as a decision over
 * its own options: the answer is one of them or nothing. A pick with no
 * confidence is left out, since a proposal carries one.
 */
const decideCell = Effect.fn('attributeRun.decide')(function* (
  cell: Cell,
  type: AiDecisionType,
  items: ReadonlyArray<ContextItem>,
  subject: string,
  call: CellCall,
): Effect.fn.Return<CellRead, AttributeRunFailure> {
  const { def } = cell
  const instructions = decisionInstructions(cell, type)
  const opts: DecideOptions = {
    ...call,
    items,
    budgetChars:
      ATTRIBUTE_RUN_CONTEXT_CHARS + instructions.length + subject.length + 2,
    instructions,
    withReason: true,
  }
  const ids = liveOptions(def).map((o) => o.id)
  const read = <TPick>(
    d: Decided<DecisionShape>,
    picks: ReadonlyArray<{ pick: TPick; confidence?: number }>,
    toValue: (picks: ReadonlyArray<TPick>) => unknown,
  ): CellRead => {
    if (!d.readable) return { call: d.call, answer: null }
    const dropped = d.dropped.map((x) =>
      x.why === 'off-list'
        ? `${JSON.stringify(x.value)} is not an option of ${def.name}`
        : `${JSON.stringify(x.value)} was named twice or past the limit`,
    )
    const unsure = picks.find((p) => p.confidence === undefined)
    if (picks.length === 0 || unsure !== undefined) {
      if (unsure !== undefined)
        dropped.push(`the answer for ${def.name} carried no confidence`)
      return {
        call: d.call,
        answer: {
          value: undefined,
          refs: [],
          confidence: 0,
          reason: d.reason ?? '',
          dropped,
        },
      }
    }
    return {
      call: d.call,
      answer: {
        value: toValue(picks.map((p) => p.pick)),
        refs: [],
        confidence: Math.min(...picks.map((p) => p.confidence ?? 0)),
        reason: d.reason ?? '',
        dropped,
      },
    }
  }
  switch (type) {
    case 'checkbox': {
      const d = yield* decideProgram(subject, decision.yesNo, opts)
      return read(d, d.answer === null ? [] : [d.answer], (p) => p.at(0))
    }
    case 'select':
    case 'status': {
      const d = yield* decideProgram(subject, decision.oneOf(ids), opts)
      return read(d, d.answer === null ? [] : [d.answer], (p) => p.at(0))
    }
    case 'multi_select': {
      const d = yield* decideProgram(
        subject,
        decision.anyOf(ids, { max: ids.length }),
        opts,
      )
      return read(d, d.answer, (p) => [...p])
    }
    case 'rating': {
      const steps = Array.from({ length: ratingMax(def) }, (_, i) =>
        String(i + 1),
      )
      const d = yield* decideProgram(subject, decision.oneOf(steps), opts)
      return read(d, d.answer === null ? [] : [d.answer], (p) => {
        const step = p.at(0)
        return step === undefined ? undefined : Number(step)
      })
    }
  }
})

// ---------- the press ----------

export type AttributeRunEnqueued =
  | { status: 'queued' }
  | { status: 'already-running' }
  | { status: 'already-proposed' }
  | { status: 'queue-unavailable' }

export type AttributeRunRefusal = { status: 'refused'; message: string }

export const cellKey = (entityId: string, attributeId: string) =>
  `${entityId}:${attributeId}`

/**
 * Press a cell's trigger: the cell read, an open proposal refused, the
 * lane's policy checked against the record's sensitivity, then one job keyed
 * on the cell. The queue is `exclusive`, so pg-boss refuses a second send
 * while one is queued or active.
 */
export const enqueueAttributeRunProgram = Effect.fn('enqueueAttributeRun')(
  function* (
    entityId: string,
    attributeId: string,
    userId: string,
  ): Effect.fn.Return<
    AttributeRunEnqueued,
    | AttributeRunRefused
    | AttributeRunQueryFailed
    | SensitivityReadFailed
    | SensitivityEntityNotFound
    | LaneNotRouted
    | RouteReadFailed
    | SensitiveRouteRefused
  > {
    const cell = yield* readCell(entityId, attributeId)
    if (yield* openFor(cell.record.id, cell.def.slug))
      return { status: 'already-proposed' }
    const sensitivity = yield* sensitivityFor(cell.record.id)
    yield* laneTargetProgram(cell.ai.lane, {
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
    })
    const key = cellKey(cell.record.id, cell.def.id)
    const jobId = yield* query(() =>
      enqueue(
        QUEUES.attributeRun,
        { entityId: cell.record.id, attributeId: cell.def.id, userId },
        { singletonKey: key },
      ),
    )
    if (jobId !== null) return { status: 'queued' }
    const jobs = yield* query(() => jobsByKey(QUEUES.attributeRun, key))
    return jobs !== null && jobs.some(inFlight)
      ? { status: 'already-running' }
      : { status: 'queue-unavailable' }
  },
)

/** The press as the server fn runs it: every refusal becomes a sentence. */
export const pressAttributeRunProgram = Effect.fn('pressAttributeRun')(
  function* (
    entityId: string,
    attributeId: string,
    userId: string,
  ): Effect.fn.Return<AttributeRunEnqueued | AttributeRunRefusal> {
    return yield* enqueueAttributeRunProgram(
      entityId,
      attributeId,
      userId,
    ).pipe(
      Effect.catch((failure) => {
        const refused: AttributeRunRefusal = {
          status: 'refused',
          message: attributeRunMessage(failure),
        }
        return Effect.succeed(refused)
      }),
    )
  },
)

// ---------- status + the cells' proposed state ----------

const inFlight = (j: QueuedJob): boolean =>
  j.state === 'created' || j.state === 'retry' || j.state === 'active'

export type AttributeRunStatus =
  | { state: 'idle' }
  | { state: 'running' }
  /** `proposed`: the suggestions this run wrote — zero when it found none. */
  | { state: 'done'; at: string; proposed: number }
  | { state: 'failed'; message: string; at: string }

function reasonOf(output: object | null): string | null {
  if (output === null) return null
  const reason: unknown = Reflect.get(output, 'reason')
  return typeof reason === 'string' && reason !== '' ? reason : null
}

/** The latest job for a cell, as the trigger reads it. Pure over its inputs. */
export function attributeRunStatusOf(
  jobs: ReadonlyArray<QueuedJob>,
  proposedSince: (since: Date) => number,
): AttributeRunStatus {
  const latest = [...jobs]
    .sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime())
    .at(0)
  if (latest === undefined) return { state: 'idle' }
  if (inFlight(latest)) return { state: 'running' }
  const at = latest.createdOn.toISOString()
  if (latest.state === 'completed')
    return { state: 'done', at, proposed: proposedSince(latest.createdOn) }
  return {
    state: 'failed',
    message: reasonOf(latest.output) ?? 'The cell could not be run',
    at,
  }
}

export const attributeRunStatusProgram = Effect.fn('attributeRunStatus')(
  function* (
    entityId: string,
    attributeId: string,
  ): Effect.fn.Return<AttributeRunStatus, AttributeRunQueryFailed> {
    const jobs = yield* query(() =>
      jobsByKey(QUEUES.attributeRun, cellKey(entityId, attributeId)),
    )
    if (jobs === null) return { state: 'idle' }
    const registry = yield* query(() => registryFor(db, entityId))
    const slug = registry.find((d) => d.id === attributeId)?.slug
    const rows = yield* query(() =>
      db
        .select({
          payload: suggestion.payload,
          rationale: suggestion.rationale,
          createdAt: suggestion.createdAt,
        })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.entityId, entityId),
            eq(suggestion.kind, 'attribute_patch'),
          ),
        ),
    )
    const mine =
      slug === undefined ? [] : rows.filter((r) => suggestionNames(r, slug))
    return attributeRunStatusOf(
      jobs,
      (since) => mine.filter((m) => m.createdAt >= since).length,
    )
  },
)

export type OpenCellProposal = { entityId: string; slug: string }

/**
 * Every (record, attribute slug) with an open proposal, for the records a
 * surface is showing — one read for a whole table page. The trigger turns
 * into "proposed" on each of them.
 */
export const openCellProposalsProgram = Effect.fn('openCellProposals')(
  function* (
    entityIds: ReadonlyArray<string>,
  ): Effect.fn.Return<Array<OpenCellProposal>, AttributeRunQueryFailed> {
    const rows = yield* patchRows(entityIds, 'open')
    const seen = new Set<string>()
    const out: Array<OpenCellProposal> = []
    for (const r of rows) {
      if (r.entityId === null) continue
      const slugs = [
        ...Object.keys(jsonRecord(r.payload)),
        ...readOptionProposals(r.rationale).map((p) => p.slug),
      ]
      for (const slug of slugs) {
        const key = `${r.entityId}:${slug}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ entityId: r.entityId, slug })
      }
    }
    return out
  },
)

/** A cell whose value a model proposed and a person accepted, and when. */
export type AiWrittenCell = {
  entityId: string
  slug: string
  /** The accepted value, to tell whether the cell still holds it. */
  value: Json
  /** ISO instant of the acceptance. */
  at: string
}

/**
 * The latest accepted AI proposal per (record, attribute slug), for the
 * records a table page shows — what its cell marks `AI · 12 Oct` while the
 * value still matches. A proposal no run made (a plugin's) is not AI.
 */
export const aiWrittenCellsProgram = Effect.fn('aiWrittenCells')(function* (
  entityIds: ReadonlyArray<string>,
): Effect.fn.Return<Array<AiWrittenCell>, AttributeRunQueryFailed> {
  const rows = yield* query(() =>
    entityIds.length === 0
      ? Promise.resolve([])
      : db
          .select({
            entityId: suggestion.entityId,
            payload: suggestion.payload,
            decidedAt: suggestion.decidedAt,
          })
          .from(suggestion)
          .where(
            and(
              inArray(suggestion.entityId, [...entityIds]),
              eq(suggestion.kind, 'attribute_patch'),
              eq(suggestion.status, 'accepted'),
              isNotNull(suggestion.runId),
            ),
          )
          .orderBy(desc(suggestion.decidedAt)),
  )
  const seen = new Set<string>()
  const out: Array<AiWrittenCell> = []
  for (const r of rows) {
    if (r.entityId === null || r.decidedAt === null) continue
    for (const [slug, field] of Object.entries(jsonRecord(r.payload))) {
      const key = `${r.entityId}:${slug}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        entityId: r.entityId,
        slug,
        value: jsonRecord(field).value ?? null,
        at: r.decidedAt.toISOString(),
      })
    }
  }
  return out
})

// ---------- the registry proposal, decided ----------

export type OptionAdded = { attribute: string; label: string; added: boolean }

/**
 * "Add option" on a registry proposal's card: the option goes into the
 * attribute through its existing option-list edit (`updateAttributeProgram`
 * — options can be added, never removed), then the proposal closes as
 * accepted by the person who added it, through `acceptProgram`. Its patch
 * is empty, so the accept writes no value: the next run of the cell is what
 * may propose the new option as one. An option the attribute already has
 * (added by hand since) is not added twice; the proposal still closes.
 */
export const addProposedOptionProgram = Effect.fn('addProposedOption')(
  function* (
    suggestionId: string,
    label: string,
    actorId: string,
  ): Effect.fn.Return<OptionAdded, AttributeRunRefused> {
    const refuse = (message: string) => new AttributeRunRefused({ message })
    const row = yield* query(() =>
      db
        .select()
        .from(suggestion)
        .where(eq(suggestion.id, suggestionId))
        .then((rows) => rows.at(0)),
    ).pipe(Effect.mapError(() => refuse('Could not read the proposal')))
    if (!row) return yield* refuse('That proposal no longer exists')
    if (row.status !== 'open')
      return yield* refuse(`This proposal was already ${row.status}`)
    const proposal = readOptionProposals(row.rationale).find(
      (p) => p.label === label,
    )
    const { entityId } = row
    if (
      row.kind !== 'attribute_patch' ||
      proposal === undefined ||
      entityId === null
    )
      return yield* refuse('This suggestion proposes no such option')
    const registry = yield* Effect.tryPromise({
      try: () => registryFor(db, entityId),
      catch: () => refuse('This record has no attributes'),
    })
    const def = registry.find((d) => d.slug === proposal.slug)
    if (
      !def ||
      def.archived ||
      !['select', 'multi_select', 'status'].includes(def.type)
    )
      return yield* refuse(`${proposal.name} no longer takes options`)
    const current = def.options.options ?? []
    const held = current.some(
      (o) => o.label.toLowerCase() === label.toLowerCase(),
    )
    if (!held)
      yield* updateAttributeProgram({
        id: def.id,
        options: [
          ...current.map((o) => ({
            id: o.id,
            label: o.label,
            group: o.group,
            color: o.color,
            archived: o.archived,
          })),
          { label },
        ],
      }).pipe(
        Effect.mapError((failure) =>
          refuse(
            'message' in failure && typeof failure.message === 'string'
              ? failure.message
              : `Could not add the option to ${def.name}`,
          ),
        ),
      )
    yield* acceptProgram(row.id, { type: 'user', id: actorId }).pipe(
      Effect.mapError((failure) => refuse(suggestionMessage(failure))),
    )
    return { attribute: def.name, label, added: !held }
  },
)
