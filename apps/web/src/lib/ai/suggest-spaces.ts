import { Effect, Option, Schema } from 'effect'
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
import { JSON_SCHEMA_DRAFT } from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { between, finite } from '@spaces/core/attributes/registry'
import { enqueue, jobsByKey } from '#/lib/queue'
import { liveSpaceSql } from '#/lib/spaces/live'
import { rejectionStands } from '@spaces/core/standing/rejection'
import type { QueuedJob } from '#/lib/queue'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import { SimilarLaneLive } from './similar'
import type { ContextItem } from '@spaces/core/context/types'
import { completeMessage, completeProgram, laneTargetProgram } from './complete'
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
 * Space-tag suggestions: "Suggest spaces" asks `complete('classify')` where a
 * record belongs in the live space tree, one level at a time; each branch's
 * answer becomes a `space_tag` suggestion. Only accepting one tags the
 * record — AI tags are never silently written.
 *
 * - The walk: one call over the top-level spaces, then one over the children
 *   of each space picked, with `stays here` as an answer, until a branch ends.
 *   A branch proposes the deepest space picked on it, at the lowest
 *   confidence along it. Each option shows its criteria, or else the names of
 *   what it contains; no call lists the whole tree.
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

/** A live space as the walk reads it. */
type TreeSpace = {
  id: string
  parentId: string | null
  name: string
  /** Its path of names ("Energy / Storage / Grid batteries"): the payload's label. */
  label: string
  criteria: string | null
}

type Tree = {
  byId: ReadonlyMap<string, TreeSpace>
  /** The live spaces directly under a space, or the top level for null. */
  children: (id: string | null) => ReadonlyArray<TreeSpace>
}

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
    const byId = new Map<string, TreeSpace>()
    const under = new Map<string | null, Array<TreeSpace>>()
    for (const r of rows) {
      const segments = r.path.split('.')
      const names = segments.map(
        (_, i) => nameAt.get(segments.slice(0, i + 1).join('.')) ?? r.name,
      )
      const node: TreeSpace = {
        id: r.id,
        parentId: r.parentId,
        name: r.name,
        label: names.join(' / '),
        criteria: r.criteria,
      }
      byId.set(r.id, node)
      under.set(r.parentId, [...(under.get(r.parentId) ?? []), node])
    }
    return { byId, children: (id) => under.get(id) ?? [] }
  })

/**
 * Whether a space is worth offering: it may be proposed, or something below
 * it may. A carried or rejected space with a proposable child is still
 * walked through, since the child may fit better.
 */
function leadsSomewhere(
  tree: Tree,
  proposable: (s: TreeSpace) => boolean,
): (s: TreeSpace) => boolean {
  const memo = new Map<string, boolean>()
  const leads = (s: TreeSpace): boolean => {
    const known = memo.get(s.id)
    if (known !== undefined) return known
    const out = proposable(s) || tree.children(s.id).some(leads)
    memo.set(s.id, out)
    return out
  }
  return leads
}

// ---------- one level's question ----------

/** At most this many picks at one level. */
const PICKS_PER_LEVEL = 3
/** At most this many model calls for one run. */
const CALLS_MAX = 12
const CRITERIA_CHARS = 200
const CONTAINS_MAX = 8
/** The answer that ends a branch at the space above the options. */
const STAYS_HERE = 'stays here'

/** The answer's shape, read leniently: the ids are checked after. */
const answerSchema = Schema.decodeUnknownOption(
  Schema.Struct({
    spaces: Schema.Array(
      Schema.Struct({
        spaceId: Schema.String,
        confidence: Schema.optional(Schema.Number.check(finite, between(0, 1))),
      }),
    ),
    reason: Schema.optional(Schema.String),
  }),
)

/** The model's answer, read leniently; null when it is in no shape to be read. */
export function readSpacesAnswer(output: unknown) {
  return Option.getOrNull(answerSchema(output))
}

function outputSchema(ids: ReadonlyArray<string>): JsonSchema {
  return {
    $schema: JSON_SCHEMA_DRAFT,
    title: 'space picks',
    type: 'object',
    properties: {
      spaces: {
        type: 'array',
        description: `The listed spaces the record belongs under, most likely first; at most ${String(PICKS_PER_LEVEL)}. Empty when none fits.`,
        maxItems: PICKS_PER_LEVEL,
        items: {
          type: 'object',
          properties: {
            spaceId: { type: 'string', enum: [...ids] },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
          },
          required: ['spaceId', 'confidence'],
          additionalProperties: false,
        },
      },
      reason: {
        type: 'string',
        description: 'One or two sentences: what in the record placed it.',
      },
    },
    required: ['spaces', 'reason'],
    additionalProperties: false,
  }
}

const INSTRUCTIONS = [
  'Place the record below in the fund’s space tree, one level at a time. A space is a market, sector or theme the fund tracks, and its criteria say what belongs in it. A record may sit under several spaces, or under none.',
  `Each question lists the spaces at one level. Answer with at most ${String(PICKS_PER_LEVEL)} of their ids, most likely first, each with a confidence between 0 and 1, and give a short reason. Where "${STAYS_HERE}" is listed, it means the record belongs in the space above and none of the listed spaces fits it better. Propose only what the context supports; an empty answer is right when nothing fits.`,
].join('\n')

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** One option: its name, then its criteria, or else what it contains. */
function optionLines(s: TreeSpace, tree: Tree): string {
  const head = `${s.id} — ${s.name}`
  if (s.criteria !== null)
    return `${head}\n  Criteria: ${oneLine(s.criteria, CRITERIA_CHARS)}`
  const inside = tree
    .children(s.id)
    .slice(0, CONTAINS_MAX)
    .map((c) => c.name)
  return inside.length === 0
    ? head
    : `${head}\n  Contains: ${inside.join(', ')}`
}

const branchLine = (path: ReadonlyArray<TreeSpace>) =>
  path.map((s) => s.name).join(' › ')

function question(
  record: string,
  path: ReadonlyArray<TreeSpace>,
  options: ReadonlyArray<TreeSpace>,
  tree: Tree,
  staysHere: boolean,
): string {
  const parent = path.at(-1)
  return [
    parent === undefined
      ? `Which of these top-level spaces does "${record}" belong under, if any?`
      : `"${record}" belongs under ${branchLine(path)}. Which of the spaces inside ${parent.name} fits it better, if any?`,
    'Spaces (id — name):',
    ...options.map((o) => optionLines(o, tree)),
    ...(staysHere && parent !== undefined
      ? [`${STAYS_HERE} — ${parent.name} itself`]
      : []),
  ].join('\n')
}

type Dropped = { spaceId: string; why: string }

/** One pick at a level: a space to go down into, or null for `stays here`. */
type LevelPick = { to: TreeSpace | null; confidence: number | undefined }

/**
 * The validator for one level's answer, held to the options it was asked
 * over: an id not among them, a repeat, or a pick past the first three is
 * dropped with why, never followed and never a failure.
 */
function keepAtLevel(
  answers: ReadonlyArray<{ spaceId: string; confidence?: number | undefined }>,
  level: {
    parent: TreeSpace | null
    options: ReadonlyArray<TreeSpace>
    staysHere: boolean
    tree: Tree
    whyNot: (s: TreeSpace) => string | null
  },
): { picks: Array<LevelPick>; dropped: Array<Dropped> } {
  const offered = new Map(level.options.map((o) => [o.id, o]))
  const named = new Set<string>()
  const picks: Array<LevelPick> = []
  const dropped: Array<Dropped> = []
  for (const a of answers) {
    const here = a.spaceId === STAYS_HERE && level.staysHere
    const found = offered.get(a.spaceId)
    if (!here && found === undefined) {
      // A space kept off the list because it can lead to no proposal says why.
      const known =
        a.spaceId === STAYS_HERE ? level.parent : level.tree.byId.get(a.spaceId)
      const why =
        known !== undefined && known !== null ? level.whyNot(known) : null
      dropped.push({
        spaceId: a.spaceId,
        why:
          why ?? `${JSON.stringify(a.spaceId)} is not among the spaces asked`,
      })
      continue
    }
    const name = found === undefined ? `"${STAYS_HERE}"` : found.label
    if (named.has(a.spaceId)) {
      dropped.push({ spaceId: a.spaceId, why: `${name} was named twice` })
      continue
    }
    named.add(a.spaceId)
    if (picks.length >= PICKS_PER_LEVEL) {
      dropped.push({
        spaceId: a.spaceId,
        why: `${name} is past the first ${String(PICKS_PER_LEVEL)} at its level`,
      })
      continue
    }
    picks.push({ to: found ?? null, confidence: a.confidence })
  }
  return { picks, dropped }
}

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

/** A branch being walked: the spaces picked on it so far, top first. */
type Branch = {
  path: ReadonlyArray<TreeSpace>
  /** The lowest confidence given along it. */
  confidence: number | undefined
  /** The reason given at the level that last moved it. */
  reason: string | undefined
}

const lowest = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b)

/** Most confident first; a pick with no confidence last. */
const byConfidence = (
  a: { confidence: number | undefined },
  b: { confidence: number | undefined },
) => (b.confidence ?? -1) - (a.confidence ?? -1)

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
    const answered = yield* completeProgram('classify', [], outputSchema(ids), {
      caller: { type: 'user', id: input.userId },
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
      // The instructions, the shared context and the whole subject: neither
      // the context, already cut to its share, nor a level is cut again.
      budgetChars: INSTRUCTIONS.length + 2 + shared.length + subject.length + 1,
      instructions: INSTRUCTIONS,
      shared,
      subject,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      runId,
    })
    yield* run.step({
      ...callStep('classify', refs, answered, null, input.jobRunId),
      ...batch,
    })
    return readSpacesAnswer(
      answered.output.kind === 'object' ? answered.output.object : undefined,
    )
  })

  // Breadth first, so every branch gets its next level before any gets two
  // more, and the call limit cuts the deepest, least confident levels.
  const dropped: Array<Dropped> = []
  const ends: Array<Branch & { at: TreeSpace }> = []
  const open: Array<Branch> = [
    { path: [], confidence: undefined, reason: undefined },
  ]
  let calls = 0
  let readable = false
  for (let b = open.shift(); b !== undefined; b = open.shift()) {
    const parent = b.path.at(-1) ?? null
    const options = tree.children(parent?.id ?? null).filter(leads)
    if (parent !== null && (options.length === 0 || calls >= CALLS_MAX)) {
      ends.push({ ...b, at: parent })
      continue
    }
    const staysHere = parent !== null && whyNot(parent) === null
    calls += 1
    const answer = yield* ask(
      question(record.name, b.path, options, tree, staysHere),
      [...options.map((o) => o.id), ...(staysHere ? [STAYS_HERE] : [])],
    )
    if (parent === null) readable = answer !== null
    const said = answer?.reason?.trim()
    const reason = said === undefined || said === '' ? undefined : said
    const level = keepAtLevel(answer?.spaces ?? [], {
      parent,
      options,
      staysHere,
      tree,
      whyNot,
    })
    dropped.push(...level.dropped)
    const deeper = level.picks.flatMap((p) =>
      p.to === null ? [] : [{ to: p.to, confidence: p.confidence }],
    )
    if (parent === null || deeper.length > 0) {
      // A deeper pick beside `stays here` wins: the branch proposes the
      // deepest space picked on it.
      for (const p of deeper.sort(byConfidence))
        open.push({
          path: [...b.path, p.to],
          confidence: lowest(b.confidence, p.confidence),
          reason,
        })
      continue
    }
    // `stays here`, or nothing below fits: the branch ends at the parent.
    const here = level.picks.find((p) => p.to === null)
    ends.push(
      here === undefined
        ? { ...b, at: parent }
        : {
            path: b.path,
            confidence: lowest(b.confidence, here.confidence),
            reason: reason ?? b.reason,
            at: parent,
          },
    )
  }

  const ranked: Array<Branch & { at: TreeSpace }> = []
  for (const e of ends) {
    const why = whyNot(e.at)
    if (why === null) ranked.push(e)
    else dropped.push({ spaceId: e.at.id, why })
  }
  ranked.sort(byConfidence)
  for (const e of ranked.slice(SUGGEST_SPACES_MAX))
    dropped.push({
      spaceId: e.at.id,
      why: `${e.at.label} is past the first ${String(SUGGEST_SPACES_MAX)}`,
    })
  const proposals = ranked.slice(0, SUGGEST_SPACES_MAX)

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
    const jobId = yield* query(() =>
      enqueue(
        QUEUES.suggestSpaces,
        { entityId: record.id, userId },
        { singletonKey: record.id },
      ),
    )
    if (jobId !== null) return { status: 'queued' }
    const jobs = yield* query(() => jobsByKey(QUEUES.suggestSpaces, record.id))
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
