import { Effect, Option, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, asc, desc, eq, inArray, isNull, like, ne, sql } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { aiRun, entity, entitySpace, suggestion } from '@spaces/db/schema'
import type { AiRunStatus } from '@spaces/db/schema'
import { ref } from '@spaces/core/context/ref'
import {
  criteriaHistoryOn,
  liveCriteria,
} from '@spaces/core/writes/standing/read'
import type { ContextItem } from '@spaces/core/context/types'
import { JSON_SCHEMA_DRAFT } from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import type { SpaceTagPayload } from '@spaces/core/ai/space-tag'
import type { SpaceUntagPayload } from '@spaces/core/ai/space-untag'
import { between, finite } from '@spaces/core/attributes/registry'
import { QUEUES } from '@spaces/core/queue/names'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import type { SuggestionFailure } from '@spaces/core/writes/suggestions/propose'
import { enqueue, jobsByKey } from '#/lib/queue'
import type { QueuedJob } from '#/lib/queue'
import {
  liveLine,
  recheckCandidates,
  companiesWord,
} from '#/lib/spaces/recheck'
import type {
  CriteriaLine,
  RecheckProposal,
  RecheckQuestion,
} from '#/lib/spaces/recheck'
import { capMessage } from './caps'
import { completeMessage, completeProgram, laneTargetProgram } from './complete'
import type { CompleteFailure } from './complete'
import { renderPrompt } from './prompt'
import { suggestionMessage } from './propose'
import { providerFailure } from './providers/test-call'
import { excludeSensitiveProgram } from './route'
import {
  callStep,
  closeRunProgram,
  openRunProgram,
  addStepProgram,
} from './run'
import type { RunWriteFailed } from './run'
import { sensitivityFor } from './sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from './sensitivity-for'
import { SimilarLaneLive } from './similar'

/**
 * Re-check: after a space's criteria change, ask again of each record once
 * turned down for it whether it belongs now, and of each company filed
 * directly in it whether it still belongs. Nothing runs until a person
 * presses `Re-check`; the count a press would ask is `recheckCandidates`.
 *
 * - One worker job keyed on the space, one `ai_run` for it (the space is
 *   its record), one step per record: the call's step names the record
 *   (`subject`), the live criteria line (`line:<id>` in its refs) and, for
 *   a filed company, `question: 'still'`; a sensitive record on a cloud
 *   route gets a `skipped` step and no call.
 * - Each call is shown the space's path, the live criteria of the space and
 *   of every space above it, and the record's context; it answers yes or
 *   no with a confidence and a reason.
 * - Turned down: a yes is a `space_tag` proposal whose payload's `origin`
 *   names the re-check and the line; Review stands it under the space. A
 *   no writes nothing.
 * - Filed: a no is a `space_untag` proposal with the same `origin`; a yes,
 *   or an answer that does not read, writes nothing. Only a person's accept
 *   removes the filing.
 * - Either way the run's step keeps the record from being asked that
 *   question again until the criteria next change.
 * - The daily cap stops the run `failed`, its stop line in `ai_run.error`;
 *   the records it did not reach stay in the count for the next press.
 */

/** The record's context, per call. */
export const RECHECK_CONTEXT_CHARS = 8_000
const CRITERIA_CHARS = 600

/** What the Usage page lists a re-check as, before the space's path. */
export const RECHECK_TASK = 'Re-check'

export const recheckTask = (label: string) => `${RECHECK_TASK} · ${label}`

export class RecheckRefused extends Schema.TaggedError<RecheckRefused>()(
  'RecheckRefused',
  { message: Schema.String },
) {}

export class RecheckQueryFailed extends Schema.TaggedError<RecheckQueryFailed>()(
  'RecheckQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.spaces
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RecheckQueryFailed({ cause }),
  })

// ---------- the space and who it would ask ----------

/** The space as a call shows it: its path, and the criteria down it. */
type SpaceRead = {
  id: string
  name: string
  /** `Energy / Storage / Grid batteries`. */
  label: string
  /** Top first, the space itself last; a level with no criteria is left out. */
  criteria: Array<{ name: string; text: string }>
  lines: Array<CriteriaLine>
}

const readSpace = Effect.fn('recheck.space')(function* (
  spaceId: string,
): Effect.fn.Return<SpaceRead, RecheckRefused | RecheckQueryFailed> {
  // The space and every space above it, top first, each with its live
  // criteria; an archived space, or one under an archive, is not re-checked.
  const chain = yield* query(() =>
    db.execute<{
      id: string
      name: string
      criteria: string | null
      archived: boolean
    }>(sql`
      select a.entity_id as id, e.canonical_name as name,
        ${liveCriteria(sql`a.entity_id`)} as criteria,
        a.archived_at is not null as archived
      from space s
      join space a on a.path @> s.path
      join entity e on e.id = a.entity_id
      where s.entity_id = ${spaceId}::uuid
      order by nlevel(a.path)
    `),
  )
  const rows = chain.rows
  const self = rows.at(-1)
  if (self === undefined || self.id !== spaceId)
    return yield* new RecheckRefused({ message: 'That space is gone' })
  if (rows.some((r) => r.archived))
    return yield* new RecheckRefused({
      message: 'An archived space is not re-checked',
    })
  const lines = yield* query(() => criteriaHistoryOn(db, [spaceId]))
  return {
    id: self.id,
    name: self.name,
    label: rows.map((r) => r.name).join(' / '),
    criteria: rows.flatMap((r) =>
      r.criteria === null ? [] : [{ name: r.name, text: r.criteria }],
    ),
    lines,
  }
})

/** The space's settled re-check runs, newest first. */
const settledRuns = (spaceId: string) =>
  query(() =>
    db
      .select({
        id: aiRun.id,
        status: aiRun.status,
        error: aiRun.error,
        startedAt: aiRun.startedAt,
        steps: aiRun.steps,
      })
      .from(aiRun)
      .where(
        and(
          eq(aiRun.entityId, spaceId),
          like(aiRun.task, `${RECHECK_TASK}%`),
          ne(aiRun.status, 'running'),
        ),
      )
      .orderBy(desc(aiRun.startedAt)),
  )

/** The records a press on this space would ask, in proposal order. */
const candidatesOf = Effect.fn('recheck.candidates')(function* (
  spaceId: string,
  lines: ReadonlyArray<CriteriaLine>,
) {
  const proposalsOf = (kind: 'space_tag' | 'space_untag') =>
    query(() =>
      db
        .select({
          entityId: entity.id,
          status: suggestion.status,
          decidedAt: suggestion.decidedAt,
        })
        .from(suggestion)
        .innerJoin(entity, eq(entity.id, suggestion.entityId))
        .where(
          and(
            eq(suggestion.kind, kind),
            sql`${suggestion.payload} ->> 'spaceId' = ${spaceId}`,
            isNull(entity.mergedIntoId),
            isNull(entity.archivedAt),
            ne(entity.kind, 'space'),
          ),
        )
        .orderBy(asc(suggestion.createdAt), asc(suggestion.id)),
    )
  const [proposals, removals, carried, runs] = yield* Effect.all([
    proposalsOf('space_tag'),
    proposalsOf('space_untag'),
    // Filed directly here: a company filed only in a space below is that
    // space's to ask.
    query(() =>
      db
        .select({
          entityId: entitySpace.entityId,
          kind: entity.kind,
          live: sql<boolean>`${entity.mergedIntoId} is null and ${entity.archivedAt} is null`,
        })
        .from(entitySpace)
        .innerJoin(entity, eq(entity.id, entitySpace.entityId))
        .where(eq(entitySpace.spaceId, spaceId))
        .orderBy(asc(entitySpace.createdAt), asc(entitySpace.entityId)),
    ),
    settledRuns(spaceId),
  ])
  const turnedDown: Array<RecheckProposal> = proposals
  const removed: Array<RecheckProposal> = removals
  return recheckCandidates({
    proposals: turnedDown,
    removals: removed,
    lines,
    carried: new Set(carried.map((c) => c.entityId)),
    filed: carried
      .filter((c) => c.kind === 'company' && c.live)
      .map((c) => c.entityId),
    runs,
  })
})

/** What the space page offers: the count, the live line's date, the answers waiting. */
export type RecheckOffer = {
  /** Records a press would ask. */
  count: number
  /** When the live criteria line began, ISO; null with no criteria. */
  lineSince: string | null
  /**
   * Open re-check proposals under this space, by group: to file, to
   * remove. A group's row is drawn when its count is above zero.
   */
  groups: { mayNowBelong: number; mayNoLongerBelong: number }
}

/** Open proposals a re-check of this space left, by kind. */
const openRecheckCount = (spaceId: string) =>
  query(async () => {
    const rows = await db
      .select({ kind: suggestion.kind, n: sql<number>`count(*)::int` })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.status, 'open'),
          inArray(suggestion.kind, ['space_tag', 'space_untag']),
          sql`${suggestion.payload} ->> 'spaceId' = ${spaceId}`,
          sql`${suggestion.payload} -> 'origin' ->> 'kind' = 'recheck'`,
        ),
      )
      .groupBy(suggestion.kind)
    const of = (kind: 'space_tag' | 'space_untag') =>
      rows.find((r) => r.kind === kind)?.n ?? 0
    return {
      mayNowBelong: of('space_tag'),
      mayNoLongerBelong: of('space_untag'),
    }
  })

export const recheckOfferProgram = Effect.fn('recheckOffer')(function* (
  spaceId: string,
): Effect.fn.Return<RecheckOffer, RecheckQueryFailed> {
  const lines = yield* query(() => criteriaHistoryOn(db, [spaceId]))
  const [candidates, open] = yield* Effect.all([
    candidatesOf(spaceId, lines),
    openRecheckCount(spaceId),
  ])
  const live = liveLine(lines)
  return {
    count: candidates.length,
    lineSince: live === null ? null : live.createdAt.toISOString(),
    groups: open,
  }
})

// ---------- one call ----------

/** The step's mark for a filed company's question; nothing for the other. */
const questionMark = (subject: { question: RecheckQuestion }) =>
  subject.question === 'still' ? { question: 'still' as const } : {}

const answerSchema = Schema.decodeUnknownOption(
  Schema.Struct({
    belongs: Schema.Boolean,
    confidence: Schema.optional(Schema.Number.check(finite, between(0, 1))),
    reason: Schema.optional(Schema.String),
  }),
)

/** The model's answer, or null when it is in no shape to be read. */
export function readRecheckAnswer(output: unknown) {
  return Option.getOrNull(answerSchema(output))
}

const OUTPUT_SCHEMA: JsonSchema = {
  $schema: JSON_SCHEMA_DRAFT,
  title: 'space fit',
  type: 'object',
  properties: {
    belongs: {
      type: 'boolean',
      description: 'Whether the record belongs in the space.',
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: {
      type: 'string',
      description: 'One or two sentences: what in the record decided it.',
    },
  },
  required: ['belongs', 'confidence', 'reason'],
  additionalProperties: false,
}

const INSTRUCTIONS = [
  'Decide whether the record below belongs in one space of the fund’s space tree. A space is a market, sector or theme the fund tracks; its criteria say what belongs in it, and a space sits inside the spaces above it, so their criteria hold too.',
  'Judge it only against the criteria shown. Answer whether it belongs, with a confidence between 0 and 1 and a short reason.',
].join('\n')

/**
 * Where the record stands with the space, and which way doubt falls: a
 * turned-down record is filed only on evidence, and a filed one is removed
 * only on evidence. Per record, so the shared prefix stays shared.
 */
const FRAMING: Record<RecheckQuestion, string> = {
  now: 'The record was turned down for this space under earlier criteria. Say yes only when the context supports it.',
  still:
    'The record is filed in this space now. Say no only when the context shows it does not fit the criteria.',
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** The space as every call of a run is shown it: the shared prefix. */
export function spaceBrief(s: Pick<SpaceRead, 'label' | 'criteria'>): string {
  return [
    `The space: ${s.label}`,
    ...(s.criteria.length === 0
      ? ['No criteria are written for it or the spaces above it.']
      : s.criteria.map(
          (c) => `Criteria of ${c.name}: ${oneLine(c.text, CRITERIA_CHARS)}`,
        )),
  ].join('\n')
}

// ---------- the run (worker) ----------

export type RecheckInput = {
  spaceId: string
  /** Who pressed Re-check — every call's caller and every proposal's proposer. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  jobRunId?: string
}

export type RecheckResult = {
  /** The run's `ai_run` id; null when nobody was left to ask. */
  runId: string | null
  /** Records the model was asked about. */
  asked: number
  /** `space_tag` and `space_untag` proposals written. */
  proposed: number
  /** Sensitive records skipped: the lane's route is not local. */
  skipped: number
  /** Records that failed on their own, each with why. */
  failed: Array<string>
  /** Why the run stopped before the end; null when it asked everyone. */
  stopped: string | null
}

type Subject = { id: string; name: string; question: RecheckQuestion }

type RowFailure =
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound
  | RecheckQueryFailed

/** The sentence one record's failure is shown as. */
export function recheckMessage(failure: RowFailure | RecheckRefused): string {
  switch (failure._tag) {
    case 'RecheckRefused':
      return failure.message
    case 'RecheckQueryFailed':
      return 'Could not read the space or its companies'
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

/**
 * Failures that belong to one record: the walk counts them and goes on.
 * Every other one (the cap, an unrouted lane, a missing key, an unwritable
 * run log) would fail the next record the same way, so it stops the run.
 */
const rowLocal = (f: RowFailure): boolean =>
  f._tag === 'SensitivityEntityNotFound' ||
  f._tag === 'ProviderCallFailed' ||
  f._tag === 'SuggestionInvalid' ||
  f._tag === 'EntityNotFound' ||
  f._tag === 'PromptOverBudget'

/** The line `ai_run.error` carries for a run that stopped early. */
export const recheckStopLine = (why: string, asked: number, left: number) =>
  `${why}. Stopped with ${companiesWord(asked)} asked, ${String(left)} left.`

export const recheckSpaceProgram = Effect.fn('recheckSpace')(function* (
  input: RecheckInput,
): Effect.fn.Return<
  RecheckResult,
  RecheckRefused | RecheckQueryFailed | RunWriteFailed
> {
  const target = yield* readSpace(input.spaceId)
  const asks = yield* candidatesOf(target.id, target.lines)
  const ids = asks.map((a) => a.entityId)
  if (ids.length === 0)
    return {
      runId: null,
      asked: 0,
      proposed: 0,
      skipped: 0,
      failed: [],
      stopped: null,
    }
  const live = liveLine(target.lines)
  const lineRefs = live === null ? [] : [ref.line(live.id)]
  const names = new Map(
    (yield* query(() =>
      db
        .select({ id: entity.id, name: entity.canonicalName })
        .from(entity)
        .where(inArray(entity.id, ids)),
    )).map((r) => [r.id, r.name]),
  )
  const subjects: Array<Subject> = asks.map((a) => ({
    id: a.entityId,
    name: names.get(a.entityId) ?? 'A record',
    question: a.question,
  }))

  const runId = yield* openRunProgram({
    task: recheckTask(target.label),
    entityId: target.id,
    startedBy: { type: 'user', id: input.userId },
  })
  const shared = spaceBrief(target)

  /** One record: skipped, answered with nothing to write, or proposed. */
  const askOne = Effect.fn('recheck.ask')(function* (
    subject: Subject,
  ): Effect.fn.Return<'skipped' | 'no' | 'yes', RowFailure | RunWriteFailed> {
    // 'yes' is a proposal written, 'no' an answer that writes nothing.
    const sensitivity = yield* sensitivityFor(subject.id)
    if (sensitivity.sensitivity === 'sensitive') {
      const routed = yield* Effect.result(
        laneTargetProgram('classify', {
          sensitivity: 'sensitive',
          via: sensitivity.via,
        }),
      )
      if (routed._tag === 'Failure') {
        yield* addStepProgram(runId, {
          tool: 'classify',
          inputRefs: lineRefs,
          outputRef: null,
          jobRunId: input.jobRunId ?? null,
          model: null,
          tokensIn: null,
          tokensOut: null,
          tokensCached: null,
          credentialId: null,
          subject: subject.id,
          skipped: 'sensitive',
          ...questionMark(subject),
        })
        return 'skipped'
      }
    }
    const context = yield* recordContextProgram({
      entityId: subject.id,
      user: { id: input.userId },
      audience: 'shared',
      asOf: new Date().toISOString(),
      budgetChars: RECHECK_CONTEXT_CHARS,
      excludeSensitive: yield* excludeSensitiveProgram(
        'classify',
        sensitivity.sensitivity,
      ),
    }).pipe(
      Effect.provide(SimilarLaneLive),
      Effect.mapError((cause) => new RecheckQueryFailed({ cause })),
    )
    const items: Array<ContextItem> = context.items.map((i) => ({
      ref: i.ref,
      kind: i.kind,
      text: i.text,
      entityIds: [subject.id],
      at: i.at,
    }))
    const refs = items.map((i) => i.ref)
    const question = [
      `The record: ${subject.name}`,
      FRAMING[subject.question],
      renderPrompt({ items, task: '', budgetChars: RECHECK_CONTEXT_CHARS }),
      subject.question === 'still'
        ? `Does ${subject.name} still belong in ${target.label}?`
        : `Does ${subject.name} belong in ${target.label}?`,
    ]
      .filter((part) => part !== '')
      .join('\n\n')
    const answered = yield* completeProgram('classify', [], OUTPUT_SCHEMA, {
      caller: { type: 'user', id: input.userId },
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
      budgetChars:
        INSTRUCTIONS.length + 2 + shared.length + question.length + 1,
      instructions: INSTRUCTIONS,
      shared,
      subject: question,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      runId,
    })
    const answer = readRecheckAnswer(
      answered.output.kind === 'object' ? answered.output.object : undefined,
    )
    const step = (outputRef: string | null) => ({
      ...callStep(
        'classify',
        [...lineRefs, ...refs],
        answered,
        outputRef,
        input.jobRunId,
      ),
      subject: subject.id,
      ...questionMark(subject),
    })
    const said = answer?.reason?.trim() ?? ''
    const confidence =
      answer?.confidence === undefined ? {} : { confidence: answer.confidence }
    const origin = {
      kind: 'recheck' as const,
      spaceId: target.id,
      lineId: live?.id ?? null,
    }
    if (subject.question === 'still') {
      // An answer that does not read never proposes a removal.
      if (answer === null || answer.belongs) {
        yield* addStepProgram(runId, step(null))
        return 'no'
      }
      const removal: SpaceUntagPayload = {
        spaceId: target.id,
        label: target.label,
        ...confidence,
        origin,
      }
      const proposed = yield* proposeProgram({
        entityId: subject.id,
        kind: 'space_untag',
        payload: removal,
        rationale: [
          said === '' ? null : said,
          `Asked again after ${target.name}’s criteria changed. Accepting removes ${subject.name} from ${target.label}; nothing else runs.`,
        ]
          .filter((l) => l !== null)
          .join('\n'),
        refs: [...lineRefs, ...refs],
        runId,
        proposedBy: { type: 'user', id: input.userId },
      })
      yield* addStepProgram(runId, step(`suggestion:${proposed.id}`))
      return 'yes'
    }
    if (answer === null || !answer.belongs) {
      yield* addStepProgram(runId, step(null))
      return 'no'
    }
    const payload: SpaceTagPayload = {
      spaceId: target.id,
      label: target.label,
      ...confidence,
      origin,
    }
    const proposed = yield* proposeProgram({
      entityId: subject.id,
      kind: 'space_tag',
      payload,
      rationale: [
        said === '' ? null : said,
        `Asked again after ${target.name}’s criteria changed. Accepting files ${subject.name} in ${target.label}; nothing else runs.`,
      ]
        .filter((l) => l !== null)
        .join('\n'),
      refs: [...lineRefs, ...refs],
      runId,
      proposedBy: { type: 'user', id: input.userId },
    })
    yield* addStepProgram(runId, step(`suggestion:${proposed.id}`))
    return 'yes'
  })

  let asked = 0
  let proposed = 0
  let skipped = 0
  const failed: Array<string> = []
  let stopped: string | null = null
  for (const subject of subjects) {
    const one = yield* Effect.result(askOne(subject))
    if (one._tag === 'Success') {
      if (one.success === 'skipped') skipped += 1
      else asked += 1
      if (one.success === 'yes') proposed += 1
      continue
    }
    const f = one.failure
    if (f._tag === 'RunWriteFailed') {
      yield* closeRunProgram(runId, {
        status: 'failed',
        error: 'Could not record the run',
      }).pipe(Effect.ignore)
      return yield* f
    }
    if (f._tag === 'CapExceeded') {
      stopped = capMessage(f)
      break
    }
    if (!rowLocal(f)) {
      stopped = recheckMessage(f)
      break
    }
    failed.push(`${subject.name}: ${recheckMessage(f)}`)
  }

  const left =
    stopped === null
      ? 0
      : Math.max(0, subjects.length - asked - skipped - failed.length)
  yield* closeRunProgram(
    runId,
    stopped === null
      ? { status: 'done' }
      : { status: 'failed', error: recheckStopLine(stopped, asked, left) },
  )
  return { runId, asked, proposed, skipped, failed, stopped }
})

// ---------- the press ----------

export type RecheckEnqueued =
  | { status: 'queued'; count: number }
  | { status: 'already-running' }
  | { status: 'queue-unavailable' }
  | { status: 'refused'; message: string }

const inFlight = (j: QueuedJob): boolean =>
  j.state === 'created' || j.state === 'retry' || j.state === 'active'

/**
 * `Re-check`, pressed from the toast, the `···` or the Criteria box: the
 * count again (it may have moved since the page drew it), the lane checked
 * at normal sensitivity, then one job keyed on the space. pg-boss's
 * `exclusive` policy refuses a second press while one is queued or
 * running. Every refusal comes back as a sentence.
 */
export const pressRecheckProgram = Effect.fn('pressRecheck')(function* (
  spaceId: string,
  userId: string,
): Effect.fn.Return<RecheckEnqueued> {
  const refused = (message: string): RecheckEnqueued => ({
    status: 'refused',
    message,
  })
  return yield* Effect.gen(function* () {
    const target = yield* readSpace(spaceId)
    const ids = yield* candidatesOf(target.id, target.lines)
    if (ids.length === 0)
      return refused(
        `No company is left to re-check in ${target.name} until its criteria next change`,
      )
    yield* laneTargetProgram('classify', { sensitivity: 'normal' })
    const jobId = yield* query(() =>
      enqueue(
        QUEUES.recheckSpace,
        { spaceId: target.id, userId },
        { singletonKey: target.id },
      ),
    )
    if (jobId !== null)
      return { status: 'queued', count: ids.length } satisfies RecheckEnqueued
    const jobs = yield* query(() => jobsByKey(QUEUES.recheckSpace, target.id))
    return jobs !== null && jobs.some(inFlight)
      ? ({ status: 'already-running' } satisfies RecheckEnqueued)
      : ({ status: 'queue-unavailable' } satisfies RecheckEnqueued)
  }).pipe(
    Effect.catch((failure) =>
      Effect.succeed(
        refused(
          failure._tag === 'RecheckRefused'
            ? failure.message
            : failure._tag === 'RecheckQueryFailed'
              ? 'Could not read the space or its companies'
              : completeMessage(failure),
        ),
      ),
    ),
  )
})

// ---------- status ----------

export type RecheckStatus =
  | { state: 'idle' }
  | { state: 'running' }
  /** `proposed`: what the run left in Review; `skipped`: sensitive records not sent. */
  | { state: 'done'; at: string; proposed: number; skipped: number }
  | { state: 'failed'; message: string; at: string }

type RunRead = {
  status: AiRunStatus
  error: string | null
  startedAt: Date
  steps: ReadonlyArray<{ output_ref: string | null; skipped?: string }>
}

/** The wrapper's `JobOutcome.reason`, read off a settled job's output. */
function reasonOf(output: object | null): string | null {
  if (output === null) return null
  const reason: unknown = Reflect.get(output, 'reason')
  return typeof reason === 'string' && reason !== '' ? reason : null
}

/**
 * The latest job for a space, as the page reads it. A completed job's run
 * is the newest re-check run started since the job was queued; none means
 * nobody was left to ask. A run the cap stopped says its stop line.
 */
export function recheckStatusOf(
  jobs: ReadonlyArray<QueuedJob>,
  latestRun: RunRead | null,
): RecheckStatus {
  const latest = [...jobs]
    .sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime())
    .at(0)
  if (latest === undefined) return { state: 'idle' }
  if (inFlight(latest)) return { state: 'running' }
  const at = latest.createdOn.toISOString()
  if (latest.state !== 'completed')
    return {
      state: 'failed',
      message: reasonOf(latest.output) ?? 'The re-check could not run',
      at,
    }
  const run =
    latestRun !== null && latestRun.startedAt >= latest.createdOn
      ? latestRun
      : null
  if (run === null) return { state: 'done', at, proposed: 0, skipped: 0 }
  if (run.status === 'failed')
    return {
      state: 'failed',
      message: run.error ?? 'The re-check stopped',
      at,
    }
  return {
    state: 'done',
    at,
    proposed: run.steps.filter(
      (s) => s.output_ref !== null && s.output_ref.startsWith('suggestion:'),
    ).length,
    skipped: run.steps.filter((s) => s.skipped !== undefined).length,
  }
}

export const recheckStatusProgram = Effect.fn('recheckStatus')(function* (
  spaceId: string,
): Effect.fn.Return<RecheckStatus, RecheckQueryFailed> {
  const jobs = yield* query(() => jobsByKey(QUEUES.recheckSpace, spaceId))
  if (jobs === null) return { state: 'idle' }
  const runs = yield* settledRuns(spaceId)
  return recheckStatusOf(jobs, runs.at(0) ?? null)
})
