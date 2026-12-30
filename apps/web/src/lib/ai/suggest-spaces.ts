import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { entity, entitySpace, space, suggestion } from '@spaces/db/schema'
import {
  criteriaHistoryOn,
  liveCriteria,
} from '@spaces/core/writes/standing/read'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import type { SpaceTagPayload } from '@spaces/core/ai/space-tag'
import { QUEUES } from '@spaces/core/queue/names'
import { enqueue, jobsByKey } from '#/lib/queue'
import { liveSpaceSql } from '#/lib/spaces/live'
import { isPlacedLine } from '#/lib/spaces/place-line'
import { rejectionStands } from '@spaces/core/standing/rejection'
import type { QueuedJob } from '#/lib/queue'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import { SimilarLaneLive } from './similar'
import type { ContextItem } from '@spaces/core/context/types'
import { completeMessage, laneTargetProgram } from './complete'
import { decideProgram } from './decide'
import {
  PICKS_PER_LEVEL,
  WALK_INSTRUCTIONS as INSTRUCTIONS,
  branchLine,
  buildTree,
  leadsSomewhere,
  rankEnds,
  walkTreeProgram,
} from './space-walk'
import type { Dropped, Tree, TreeSpace } from './space-walk'
import { decision } from '@spaces/core/ai/decision'
import { renderPrompt } from './prompt'
import { callStep, withRun } from './run'
import type { RunScope } from './run'
import type { CompleteFailure, SensitiveRouteRefused } from './complete'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { suggestionMessage } from './propose'
import type {
  Suggestion,
  SuggestionFailure,
} from '@spaces/core/writes/suggestions/propose'
import { providerFailure } from './providers/test-call'
import { excludeSensitiveProgram } from './route'
import type { LaneNotRouted, RouteReadFailed } from './route'
import { sensitivityFor } from './sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from './sensitivity-for'

/**
 * Space-tag suggestions: "Suggest spaces" asks a decision (`decideProgram`) where a
 * record belongs in the live space tree, one level at a time; each branch's
 * answer becomes a `space_tag` suggestion. Only accepting one tags the
 * record. A company is not suggested for: the filing chain places it
 * (`placeCompanyProgram`), and its press goes there.
 *
 * - The walk is `walkTreeProgram`'s: a branch proposes the deepest space
 *   picked on it, at the lowest confidence along it.
 * - Never proposed: a space the record carries, one with an open or accepted
 *   proposal for it, or one whose rejection still stands (`rejectionStands`).
 *   A carried space is still walked through, since a child may fit better.
 * - Validate, don't trust: an id not among the options asked, a repeat, or a
 *   space that may not be proposed is dropped and counted in the rationale,
 *   never written, never a failure.
 * - The run is a worker job (a model call must not be somebody's request);
 *   the press checks sensitivity against the lane first (`laneTargetProgram`)
 *   and `complete()` checks it again on every call.
 */

/** The record's context, read once and shared by every call of a run. */
export const SUGGEST_SPACES_CONTEXT_CHARS = 10_000
/** At most this many spaces proposed by one run. */
export const SUGGEST_SPACES_MAX = 5

export class SuggestSpacesRefused extends Schema.TaggedError<SuggestSpacesRefused>()(
  'SuggestSpacesRefused',
  { message: Schema.String },
) {}

export class SuggestSpacesQueryFailed extends Schema.TaggedError<SuggestSpacesQueryFailed>()(
  'SuggestSpacesQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.spaces
}

export type SuggestSpacesFailure =
  | SuggestSpacesRefused
  | SuggestSpacesQueryFailed
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new SuggestSpacesQueryFailed({ cause }),
  })

/** The sentence a refused press or a failed run is shown. */
export function suggestSpacesMessage(failure: SuggestSpacesFailure): string {
  switch (failure._tag) {
    case 'SuggestSpacesRefused':
      return failure.message
    case 'SuggestSpacesQueryFailed':
      return 'Could not read the record or the space tree'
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
      // Every other failure is `complete()`'s — the unrouted lane, the
      // sensitive refusal naming the space, a cap.
      return completeMessage(failure)
  }
}

// ---------- the tree ----------

/**
 * Every live space (not archived, nor under an archive) with its live
 * criteria, read once per run. The walk only ever shows the model one
 * level of it. `space.path` is an ltree of slugs, so a label is the names
 * of the spaces at each of its prefixes.
 */
const readTree = () =>
  query(async (): Promise<Tree> => {
    const rows = await db
      .select({
        id: space.entityId,
        parentId: space.parentId,
        path: space.path,
        name: entity.canonicalName,
        criteria: liveCriteria(space.entityId),
      })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(isNull(entity.mergedIntoId), liveSpaceSql))
      .orderBy(asc(space.path))
    const nameAt = new Map(rows.map((r) => [r.path, r.name]))
    return buildTree(
      rows.map((r): TreeSpace => {
        const segments = r.path.split('.')
        const names = segments.map(
          (_, i) => nameAt.get(segments.slice(0, i + 1).join('.')) ?? r.name,
        )
        return {
          id: r.id,
          parentId: r.parentId,
          name: r.name,
          label: names.join(' / '),
          criteria: r.criteria,
        }
      }),
    )
  })

// ---------- the run (worker) ----------

export type SuggestSpacesInput = {
  entityId: string
  /** Who pressed Suggest spaces — `ai_usage.caller`, and whose context is read. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  /** ISO 8601; defaults to now. */
  asOf?: string
  jobRunId?: string
  /** A run this is a step of; absent, it opens its own. */
  runId?: string
  /**
   * The import whose batch report offered the question: its proposals carry
   * it as their origin and stand under their space in Review, and every step
   * names it, so the report can count the company asked.
   */
  batchId?: string
}

export type SuggestSpacesResult = {
  suggestions: Array<Suggestion>
  /** Answers dropped at validate time, each with why. */
  dropped: Array<Dropped>
  /** Set when the run wrote nothing, with why. */
  skipped: string | null
}

type Subject = { id: string; kind: string; name: string }

const readRecord = (entityId: string) =>
  query(async (): Promise<Subject | null> => {
    const row = (
      await db
        .select({
          id: entity.id,
          kind: entity.kind,
          name: entity.canonicalName,
          mergedIntoId: entity.mergedIntoId,
        })
        .from(entity)
        .where(eq(entity.id, entityId))
    ).at(0)
    if (!row) return null
    if (row.mergedIntoId === null) return row
    // A merged-away record's tags belong on its survivor.
    const survivor = (
      await db
        .select({
          id: entity.id,
          kind: entity.kind,
          name: entity.canonicalName,
        })
        .from(entity)
        .where(eq(entity.id, row.mergedIntoId))
    ).at(0)
    return survivor ?? null
  })

const recordOrRefuse = Effect.fn('suggestSpaces.record')(function* (
  entityId: string,
): Effect.fn.Return<Subject, SuggestSpacesRefused | SuggestSpacesQueryFailed> {
  const record = yield* readRecord(entityId)
  if (record === null)
    return yield* new SuggestSpacesRefused({ message: 'That record is gone' })
  if (record.kind === 'space')
    return yield* new SuggestSpacesRefused({
      message: 'A space is placed in the tree, not tagged into it',
    })
  return record
})

/** The spaces the record is tagged into now, by any source. */
const carriedBy = (entityId: string) =>
  query(async () => {
    const rows = await db
      .select({ spaceId: entitySpace.spaceId })
      .from(entitySpace)
      .where(eq(entitySpace.entityId, entityId))
    return new Set(rows.map((r) => r.spaceId))
  })

/**
 * The spaces a `space_tag` suggestion keeps from being proposed to this
 * record again, with that suggestion's status: an open or accepted one, or
 * a rejection that still stands (`rejectionStands`).
 */
const blockedFor = (entityId: string) =>
  query(async () => {
    const rows = await db
      .select({
        payload: suggestion.payload,
        status: suggestion.status,
        decidedAt: suggestion.decidedAt,
      })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.entityId, entityId),
          eq(suggestion.kind, 'space_tag'),
        ),
      )
    const proposals = rows.flatMap((r) => {
      const p = readSpaceTagPayload(r.payload)
      return p === null ? [] : [{ ...r, spaceId: p.spaceId }]
    })
    const rejectedIn = [
      ...new Set(
        proposals.filter((p) => p.status === 'rejected').map((p) => p.spaceId),
      ),
    ]
    const lines =
      rejectedIn.length === 0 ? [] : await criteriaHistoryOn(db, rejectedIn)
    const out = new Map<string, string>()
    for (const p of proposals) {
      const blocks =
        p.status !== 'rejected' ||
        p.decidedAt === null ||
        rejectionStands(
          p.decidedAt,
          lines.filter((l) => l.spaceId === p.spaceId),
        )
      if (blocks && !out.has(p.spaceId)) out.set(p.spaceId, p.status)
    }
    return out
  })

export const suggestSpacesProgram = Effect.fn('suggestSpaces')(function* (
  input: SuggestSpacesInput,
): Effect.fn.Return<SuggestSpacesResult, SuggestSpacesFailure> {
  return yield* withRun(
    input.runId,
    {
      task: 'Suggest spaces',
      entityId: input.entityId,
      startedBy: { type: 'user', id: input.userId },
    },
    (run) => suggestSpacesInRun(input, run),
    suggestSpacesMessage,
  )
})

const suggestSpacesInRun = Effect.fn('suggestSpaces.inRun')(function* (
  input: SuggestSpacesInput,
  run: RunScope,
): Effect.fn.Return<SuggestSpacesResult, SuggestSpacesFailure> {
  const record = yield* recordOrRefuse(input.entityId)
  const batch = input.batchId === undefined ? {} : { batch: input.batchId }
  const [tree, carried, blocked] = yield* Effect.all([
    readTree(),
    carriedBy(record.id),
    blockedFor(record.id),
  ])
  const whyNot = (s: TreeSpace): string | null => {
    if (carried.has(s.id))
      return `${s.label} is a space the record already carries`
    const status = blocked.get(s.id)
    return status === undefined
      ? null
      : `${s.label} was already proposed (${status})`
  }
  const leads = leadsSomewhere(tree, (s) => whyNot(s) === null)
  if (!tree.children(null).some(leads)) {
    // An import's question is still answered: the run says so, with no call.
    if (input.batchId !== undefined)
      yield* run.step({
        tool: 'classify',
        inputRefs: [],
        outputRef: null,
        jobRunId: input.jobRunId ?? null,
        model: null,
        tokensIn: null,
        tokensOut: null,
        tokensCached: null,
        credentialId: null,
        skipped: 'settled',
        ...batch,
      })
    return {
      suggestions: [],
      dropped: [],
      skipped:
        tree.byId.size === 0
          ? 'There are no spaces to suggest'
          : `${record.name} is in, or has been offered, every space already`,
    }
  }

  const sensitivity = yield* sensitivityFor(record.id)
  const context = yield* recordContextProgram({
    entityId: record.id,
    user: { id: input.userId },
    audience: 'shared',
    asOf: input.asOf ?? new Date().toISOString(),
    budgetChars: SUGGEST_SPACES_CONTEXT_CHARS,
    excludeSensitive: yield* excludeSensitiveProgram(
      'classify',
      sensitivity.sensitivity,
    ),
  }).pipe(
    Effect.provide(SimilarLaneLive),
    Effect.mapError((cause) => new SuggestSpacesQueryFailed({ cause })),
  )
  const items: Array<ContextItem> = context.items.map((i) => ({
    ref: i.ref,
    kind: i.kind,
    text: i.text,
    entityIds: [record.id],
    at: i.at,
  }))
  const refs = items.map((i) => i.ref)
  // Read once and sent in the system part of every call: the calls of the
  // run share it as one prefix, and only the level's options differ.
  const shared = [
    `The record: ${record.name}`,
    renderPrompt({
      items,
      task: '',
      budgetChars: SUGGEST_SPACES_CONTEXT_CHARS,
    }),
  ]
    .filter((part) => part !== '')
    .join('\n\n')
  const runId = yield* run.id

  const ask = Effect.fn('suggestSpaces.ask')(function* (
    subject: string,
    ids: ReadonlyArray<string>,
  ) {
    const decided = yield* decideProgram(
      subject,
      decision.anyOf(ids, { max: PICKS_PER_LEVEL }),
      {
        caller: { type: 'user', id: input.userId },
        sensitivity: sensitivity.sensitivity,
        ...(sensitivity.sensitivity === 'sensitive'
          ? { via: sensitivity.via }
          : {}),
        // The instructions, the shared context and the whole subject: neither
        // the context, already cut to its share, nor a level is cut again.
        budgetChars:
          INSTRUCTIONS.length + 2 + shared.length + subject.length + 1,
        instructions: INSTRUCTIONS,
        shared,
        withReason: true,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
        runId,
      },
    )
    yield* run.step({
      ...callStep('classify', refs, decided.call, null, input.jobRunId),
      ...batch,
    })
    return decided
  })

  const walk = yield* walkTreeProgram(
    { tree, record: record.name, whyNot, leads },
    ask,
  )
  const ranked = rankEnds(walk.ends, whyNot, SUGGEST_SPACES_MAX)
  const dropped = [...walk.dropped, ...ranked.dropped]
  const proposals = ranked.kept
  const readable = walk.readable

  const droppedLine =
    dropped.length === 0
      ? null
      : `Dropped ${String(dropped.length)} answer${dropped.length === 1 ? '' : 's'}: ${dropped.map((d) => d.why).join('; ')}.`

  if (proposals.length === 0)
    return {
      suggestions: [],
      dropped,
      skipped: [
        readable
          ? 'The model placed the record in no space it may propose'
          : 'The model answered in no shape a space can be read from',
        droppedLine,
      ]
        .filter((l) => l !== null)
        .join('. '),
    }

  const suggestions: Array<Suggestion> = []
  for (const e of proposals) {
    const payload: SpaceTagPayload = {
      spaceId: e.at.id,
      label: e.at.label,
      ...(e.confidence === undefined ? {} : { confidence: e.confidence }),
      ...(input.batchId === undefined
        ? {}
        : { origin: { kind: 'import', batchId: input.batchId } }),
    }
    const walked = `Read from ${record.name}’s record, level by level: ${branchLine(e.path)}.`
    // Review's row under the space shows the first line: the reason.
    const rationale = [
      ...(input.batchId === undefined
        ? [walked, e.reason ?? null]
        : [e.reason ?? null, walked]),
      droppedLine,
      'Accepting tags the record into the space; nothing else runs.',
    ]
      .filter((l) => l !== null)
      .join('\n')
    suggestions.push(
      yield* proposeProgram({
        entityId: record.id,
        kind: 'space_tag',
        payload,
        rationale,
        refs,
        runId,
        proposedBy: { type: 'user', id: input.userId },
      }),
    )
  }
  return { suggestions, dropped, skipped: null }
})

// ---------- trigger + status (the rail's two server fns) ----------

/** The queue a record's press goes to: the filing chain's for a company. */
const laneOf = (kind: string) =>
  kind === 'company' ? QUEUES.placeEntity : QUEUES.suggestSpaces

export type SuggestSpacesEnqueued =
  | { status: 'queued' }
  | { status: 'already-running' }
  | { status: 'queue-unavailable' }

/**
 * Press Suggest spaces: the lane's policy checked at the button, then one
 * job keyed on the record. The queue is `exclusive`, so pg-boss refuses a
 * second send while one is queued or active; the jobs read back tell that
 * refusal from a queue that is down.
 */
export const enqueueSuggestSpacesProgram = Effect.fn('enqueueSuggestSpaces')(
  function* (
    entityId: string,
    userId: string,
  ): Effect.fn.Return<
    SuggestSpacesEnqueued,
    | SuggestSpacesRefused
    | SuggestSpacesQueryFailed
    | SensitivityReadFailed
    | SensitivityEntityNotFound
    | LaneNotRouted
    | RouteReadFailed
    | SensitiveRouteRefused
  > {
    const record = yield* recordOrRefuse(entityId)
    const sensitivity = yield* sensitivityFor(record.id)
    // `complete()`'s own policy half: an unrouted lane, or a sensitive
    // record on a cloud route — the refusal names the space it came from.
    const target = yield* Effect.result(
      laneTargetProgram('classify', {
        sensitivity: sensitivity.sensitivity,
        ...(sensitivity.sensitivity === 'sensitive'
          ? { via: sensitivity.via }
          : {}),
      }),
    )
    if (target._tag === 'Failure') {
      const failure = target.failure
      // A sensitive record with no sensitive-scope route: say where the
      // sensitivity came from, as the cloud refusal does.
      if (
        failure._tag === 'LaneNotRouted' &&
        sensitivity.sensitivity === 'sensitive' &&
        sensitivity.via.kind === 'space'
      )
        return yield* new SuggestSpacesRefused({
          message: `${record.name} is sensitive (inherited from ${sensitivity.via.name}); no local model is routed for the classify lane`,
        })
      return yield* Effect.fail(failure)
    }
    // A company is placed by the filing chain, not suggested for.
    const queue = laneOf(record.kind)
    const jobId = yield* query(() =>
      enqueue(
        queue,
        { entityId: record.id, userId },
        { singletonKey: record.id },
      ),
    )
    if (jobId !== null) return { status: 'queued' }
    const jobs = yield* query(() => jobsByKey(queue, record.id))
    return jobs !== null && jobs.some(inFlight)
      ? { status: 'already-running' }
      : { status: 'queue-unavailable' }
  },
)

export type SuggestSpacesRefusal = { status: 'refused'; message: string }

/**
 * The press, as the server fn runs it: every refusal becomes a sentence the
 * rail's toast prints — the sensitive one naming the space — so the one
 * Effect seam (`effectFn`) rejects only on a defect.
 */
export const pressSuggestSpacesProgram = Effect.fn('pressSuggestSpaces')(
  function* (
    entityId: string,
    userId: string,
  ): Effect.fn.Return<SuggestSpacesEnqueued | SuggestSpacesRefusal> {
    return yield* enqueueSuggestSpacesProgram(entityId, userId).pipe(
      Effect.catch((failure) => {
        const refused: SuggestSpacesRefusal = {
          status: 'refused',
          message: suggestSpacesMessage(failure),
        }
        return Effect.succeed(refused)
      }),
    )
  },
)

const inFlight = (j: QueuedJob): boolean =>
  j.state === 'created' || j.state === 'retry' || j.state === 'active'

export type SuggestSpacesStatus =
  | { state: 'idle' }
  | { state: 'running' }
  /** `proposed`: the space tags this run wrote — zero when it found none. */
  | { state: 'done'; at: string; proposed: number }
  /**
   * A company's run: `message` is the run's own line (`Placed in 2 spaces ·
   * …`, `Fits no space yet`), `placed` whether the app files it anywhere now.
   */
  | { state: 'placed'; at: string; message: string; placed: boolean }
  | { state: 'failed'; message: string; at: string }

/** The wrapper's `JobOutcome.reason`, read off a settled job's output. */
function reasonOf(output: object | null): string | null {
  if (output === null) return null
  const reason: unknown = Reflect.get(output, 'reason')
  return typeof reason === 'string' && reason !== '' ? reason : null
}

/**
 * The latest job for a record, as the rail reads it. A completed run's
 * output is the wrapper's `ok`, so what it wrote is counted instead: the
 * record's `space_tag` rows made since the job was queued.
 */
export function suggestSpacesStatusOf(
  jobs: ReadonlyArray<QueuedJob>,
  proposedSince: (since: Date) => number,
): SuggestSpacesStatus {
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
    message: reasonOf(latest.output) ?? 'Spaces could not be suggested',
    at,
  }
}

export const suggestSpacesStatusProgram = Effect.fn('suggestSpacesStatus')(
  function* (
    entityId: string,
  ): Effect.fn.Return<SuggestSpacesStatus, SuggestSpacesQueryFailed> {
    const record = yield* readRecord(entityId)
    if (record?.kind === 'company') return yield* placeStatus(record.id)
    const jobs = yield* query(() => jobsByKey(QUEUES.suggestSpaces, entityId))
    if (jobs === null) return { state: 'idle' }
    const made = yield* query(() =>
      db
        .select({ createdAt: suggestion.createdAt })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.entityId, entityId),
            eq(suggestion.kind, 'space_tag'),
          ),
        ),
    )
    return suggestSpacesStatusOf(
      jobs,
      (since) => made.filter((m) => m.createdAt >= since).length,
    )
  },
)

/** A company's latest filing-chain job, as the rail reads it. */
const placeStatus = Effect.fn('suggestSpacesStatus.place')(function* (
  companyId: string,
): Effect.fn.Return<SuggestSpacesStatus, SuggestSpacesQueryFailed> {
  const jobs = yield* query(() => jobsByKey(QUEUES.placeEntity, companyId))
  return jobs === null ? { state: 'idle' } : placeStatusOf(jobs)
})

/**
 * A company's jobs as the rail reads them: a failed run is `failed`, with
 * its reason, and only a run whose line says it placed the company reads
 * `placed: true`.
 */
export function placeStatusOf(
  jobs: ReadonlyArray<QueuedJob>,
): SuggestSpacesStatus {
  const status = suggestSpacesStatusOf(jobs, () => 0)
  if (status.state !== 'done') return status
  const latest = [...jobs]
    .sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime())
    .at(0)
  const message = reasonOf(latest?.output ?? null) ?? 'The placement finished'
  return {
    state: 'placed',
    at: status.at,
    message,
    placed: isPlacedLine(message),
  }
}
