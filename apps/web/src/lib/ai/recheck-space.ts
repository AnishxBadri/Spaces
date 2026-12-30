import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, asc, desc, eq, inArray, isNull, like, ne, sql } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { aiRun, entity, entitySpace, suggestion } from '@spaces/db/schema'
import type { AiRunStatus, PlacementReason } from '@spaces/db/schema'
import { Reader } from '@spaces/core/chain/step'
import { ref } from '@spaces/core/context/ref'
import {
  criteriaHistoryOn,
  liveCriteria,
  liveCriteriaId,
} from '@spaces/core/writes/standing/read'
import type { ContextItem } from '@spaces/core/context/types'
import type { SpaceTagPayload } from '@spaces/core/ai/space-tag'
import type { SpaceUntagPayload } from '@spaces/core/ai/space-untag'
import { QUEUES } from '@spaces/core/queue/names'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import {
  checkedSince,
  readPlacementCheck,
  recordPlacementCheck,
} from '@spaces/core/writes/filings/check'
import {
  isAppRow,
  placeByApp,
  unplaceByApp,
} from '@spaces/core/writes/filings/write'
import type { DomainEvent } from '@spaces/sdk'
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
  RecheckTally,
} from '#/lib/spaces/recheck'
import { capMessage } from './caps'
import { completeMessage, laneTargetProgram } from './complete'
import { decideProgram } from './decide'
import { decision } from '@spaces/core/ai/decision'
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
import { memberReader } from './chain'
import { readEmbeddingPinProgram } from './embedding-pin'
import { emitDomainEvent } from '#/lib/events/emit'
import {
  PLACE_CANDIDATES_MAX,
  STRENGTHS,
  criteriaHash,
  databaseNow,
  lineOf,
  materialHash,
  nearestPassage,
  pathOf,
  readCompanyMaterialProgram,
  readLiveSpaces,
  sharedPart,
} from '#/lib/spaces/place-chain'
import type { CompanyMaterial, SpaceNode } from '#/lib/spaces/place-chain'
import { shortlistSpacesProgram } from '#/lib/spaces/shortlist'
import { restampUntagged } from '#/lib/spaces/tag'
import { liveSpaceAt } from '#/lib/spaces/live'

/**
 * Re-check: after a space's criteria change, ask again of the companies the
 * app placed in it, the companies near it by the shortlist that are not in
 * it, the companies a person filed in it, and each record once turned down
 * for it. Nothing runs until a person presses `Re-check`; the count a press
 * would ask is `recheckCandidates`.
 *
 * - One worker job keyed on the space, one `ai_run` for it (the space is
 *   its record), one step per record: the call's step names the record
 *   (`subject`), the live criteria line (`line:<id>` in its refs) and, for
 *   a filed company, `question: 'still'`; a sensitive record on a cloud
 *   route gets a `skipped` step and no call.
 * - A company is read as the filing chain reads it (its description and
 *   the shared documents and notes filed on it, the mandate first) and
 *   asked one decision over this space: `does`, `adjacent` or `no`. The
 *   answer applies at once to the app's own row, through the one filings
 *   writer: a row is added, its strength and reason rewritten, or taken
 *   back, and the company's `placement_check` follows. A pin is never
 *   touched: a `no` on one is a `space_untag` proposal, and only a person's
 *   accept removes it.
 * - Any other record turned down is asked yes or no with its context; a
 *   yes is a `space_tag` proposal whose payload's `origin` names the
 *   re-check and the line, and a no writes nothing.
 * - Either way the run's step keeps the record from being asked again
 *   until the criteria next change. A company whose space changed criteria
 *   or left the tree under the run, or that was merged or archived, gets no
 *   step and nothing written, so the next press counts it again; one that
 *   cannot be read or written fails alone and the run goes on.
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

/** One company could not be read or written; the run goes on to the next. */
export class RecheckCompanyFailed extends Schema.TaggedError<RecheckCompanyFailed>()(
  'RecheckCompanyFailed',
  { cause: Schema.Defect() },
) {
  override message = 'Could not read or write the company’s filing'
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

/** Companies nearest the space's fingerprint, each then tried against its own shortlist. */
export const RECHECK_NEAR_MAX = 25
/** Chunks the index walk hands back per fingerprint chunk before the company filters. */
const NEAR_CHUNKS = 200

/**
 * The companies the shortlist puts near the space and that are not filed in
 * it, nearest first: of the `max` live companies whose own material sits
 * nearest the space's fingerprint, those not filed in it whose own
 * shortlist (the five spaces the filing chain would ask, past their pins)
 * holds this space. The window is taken over every live company, filed or
 * not, so a press that files some does not pull farther ones into it. None
 * with no embedding model set. Private notes and documents are never read.
 */
const nearCompanies = Effect.fn('recheck.near')(function* (
  spaceId: string,
  max: number,
) {
  const failed = (cause: unknown) => new RecheckQueryFailed({ cause })
  const pin = yield* readEmbeddingPinProgram().pipe(Effect.mapError(failed))
  if (pin === null) return []
  const nearest = yield* query(() =>
    db.transaction(async (tx) => {
      // pgvector ≥ 0.8: walk past the chunks the filters drop.
      await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`)
      const rows = await tx.execute<{ id: string; filed: boolean }>(sql`
        with fingerprint as (
          select c.embedding from chunk c
          where c.entity_id = ${spaceId}::uuid
            and c.source_kind::text = 'space'
            and c.embedding is not null
            and c.embedding_model = ${pin.model}
        ),
        near as (
          select n.entity_id, n.source_kind, n.distance
          from fingerprint f
          cross join lateral (
            select c.entity_id, c.source_kind::text as source_kind,
                   c.embedding <=> f.embedding as distance
            from chunk c
            where c.source_kind::text <> 'space'
              and c.embedding_model = ${pin.model}
            order by c.embedding <=> f.embedding
            limit ${NEAR_CHUNKS}
          ) n
        ),
        owned as (
          select n.entity_id as company_id, n.distance from near n
          union all
          select l.to_entity_id, n.distance
          from near n
          join link l on l.from_entity_id = n.entity_id
            and l.relation = 'tagged_in'
          where n.source_kind in ('document', 'note')
            and not exists (
              select 1 from note pn
              where pn.entity_id = n.entity_id and pn.visibility = 'private'
            )
            and not exists (
              select 1 from document pd
              where pd.entity_id = n.entity_id and pd.visibility = 'private'
            )
        )
        select o.company_id as id,
               exists (
                 select 1 from entity_space es
                 where es.entity_id = o.company_id
                   and es.space_id = ${spaceId}::uuid
               ) as filed
        from owned o
        join entity e on e.id = o.company_id
          and e.kind = 'company'
          and e.merged_into_id is null
          and e.archived_at is null
        group by o.company_id
        order by min(o.distance), o.company_id
        limit ${max}
      `)
      // Filed ones leave after the limit, so the window stays put.
      return rows.rows.filter((r) => !r.filed).map((r) => r.id)
    }),
  )
  if (nearest.length === 0) return []
  const filings = yield* query(() =>
    db
      .select({
        entityId: entitySpace.entityId,
        spaceId: entitySpace.spaceId,
        source: entitySpace.source,
        createdBy: entitySpace.createdBy,
      })
      .from(entitySpace)
      .where(inArray(entitySpace.entityId, nearest)),
  )
  const near: Array<string> = []
  for (const companyId of nearest) {
    const pinned = new Set(
      filings
        .filter((f) => f.entityId === companyId && !isAppRow(f))
        .map((f) => f.spaceId),
    )
    const listed = yield* shortlistSpacesProgram(companyId, {
      limit: PLACE_CANDIDATES_MAX + pinned.size,
    }).pipe(Effect.mapError(failed))
    const picked = listed
      .filter((s) => !pinned.has(s.spaceId))
      .slice(0, PLACE_CANDIDATES_MAX)
    if (picked.some((s) => s.spaceId === spaceId)) near.push(companyId)
  }
  return near
})

/** The records a press on this space would ask, in the order they are asked. */
const candidatesOf = Effect.fn('recheck.candidates')(function* (
  spaceId: string,
  lines: ReadonlyArray<CriteriaLine>,
  nearMax: number = RECHECK_NEAR_MAX,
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
  const [proposals, removals, carried, runs, near] = yield* Effect.all([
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
    nearCompanies(spaceId, nearMax),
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
    near,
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
  /** The test seam: a smaller near window than `RECHECK_NEAR_MAX`. */
  seam: { nearMax?: number } = {},
): Effect.fn.Return<RecheckOffer, RecheckQueryFailed> {
  const lines = yield* query(() => criteriaHistoryOn(db, [spaceId]))
  const [candidates, open] = yield* Effect.all([
    candidatesOf(spaceId, lines, seam.nearMax),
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

/** The step's mark for a filed company's question; nothing for the others. */
const questionMark = (subject: { question: RecheckQuestion }) =>
  subject.question === 'still' ? { question: 'still' as const } : {}

const INSTRUCTIONS = [
  'Decide whether the record below belongs in one space of the fund’s space tree. A space is a market, sector or theme the fund tracks; its criteria say what belongs in it, and a space sits inside the spaces above it, so their criteria hold too.',
  'Judge it only against the criteria shown. Answer whether it belongs, with a confidence between 0 and 1 and a short reason.',
].join('\n')

const COMPANY_INSTRUCTIONS = [
  'Decide where the company below stands with one space of the fund’s space tree. A space is a market, sector or theme the fund tracks; its criteria say what belongs in it, and a space sits inside the spaces above it, so their criteria hold too.',
  'Answer "does" when the company serves that market today, "adjacent" when it could serve that market and does not today, "no" otherwise, with a confidence between 0 and 1 and a short reason. Judge only from what the context says.',
].join('\n')

/** A turned-down record other than a company is filed only on evidence. */
const TURNED_DOWN =
  'The record was turned down for this space under earlier criteria. Say yes only when the context supports it.'

/** A person filed it: doubt falls on the side of the pin. */
const PINNED =
  'A person filed the company in this space. Say no only when the context shows it does not fit the criteria.'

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

// ---------- the app's own filing ----------

type Filing = 'placed' | 'replaced' | 'removed'

/** What one company's answer did: to the app's row, and whether a pin was questioned. */
type Applied = {
  /** The space's criteria, or it or the company, changed since the run read them. */
  stale: boolean
  filing: Filing | null
  pinQuestioned: boolean
  emit: DomainEvent | null
}

/**
 * The company's check after a re-check wrote its filing in one space: its
 * outcome from the app's rows now standing in live spaces, and the hashes
 * the filing chain reads. Only when the last check differs from this read
 * by this space's criteria alone does the check take the present criteria
 * hash, since every other space was decided as it stands; otherwise its
 * criteria hash is null, so the chain's next trigger asks the whole tree.
 * A placement in a space below this one is null too: this space's criteria
 * hold for its children, and only the chain re-judges those.
 */
async function recheckedCheck(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  c: {
    companyId: string
    spaceId: string
    material: CompanyMaterial
    spaces: ReadonlyArray<SpaceNode>
    lines: ReadonlyArray<CriteriaLine>
    readAt: string
  },
): Promise<void> {
  const last = await readPlacementCheck(tx, c.companyId)
  const mandate = c.material.mandate
  const now = {
    materialHash: materialHash(c.material.material),
    criteriaHash: criteriaHash({ mandate, spaces: c.spaces }),
  }
  const before = [null, ...c.lines.map((l) => l.id)]
  const onlyThisSpace =
    last !== null &&
    last.materialHash === now.materialHash &&
    before.some(
      (lineId) =>
        criteriaHash({
          mandate,
          spaces: c.spaces.map((s) =>
            s.id === c.spaceId ? { ...s, lineId } : s,
          ),
        }) === last.criteriaHash,
    )
  const live = new Set(c.spaces.map((s) => s.id))
  const rows = await tx
    .select({
      spaceId: entitySpace.spaceId,
      source: entitySpace.source,
      createdBy: entitySpace.createdBy,
    })
    .from(entitySpace)
    .where(eq(entitySpace.entityId, c.companyId))
  const placed = rows.some((r) => isAppRow(r) && live.has(r.spaceId))
  const placedBelow = rows.some(
    (r) =>
      isAppRow(r) &&
      r.spaceId !== c.spaceId &&
      pathOf(c.spaces, r.spaceId).some((s) => s.id === c.spaceId),
  )
  await recordPlacementCheck(
    tx,
    c.companyId,
    {
      outcome: placed ? 'placed' : 'no_match',
      materialHash: now.materialHash,
      criteriaHash: onlyThisSpace && !placedBelow ? now.criteriaHash : null,
    },
    c.readAt,
  )
}

// ---------- the run (worker) ----------

export type RecheckInput = {
  spaceId: string
  /** Who pressed Re-check — every call's caller, every read's member and every proposal's proposer. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  /** The test seam: a smaller near window than `RECHECK_NEAR_MAX`. */
  nearMax?: number
  jobRunId?: string
}

export type RecheckResult = {
  /** The run's `ai_run` id; null when nobody was left to ask. */
  runId: string | null
  /** Records asked: a company with nothing to read is asked nothing, and counted. */
  asked: number
  /** Companies the app filed in the space. */
  added: number
  /** The app's own filings taken out of it. */
  removed: number
  /** `space_tag` and `space_untag` proposals written. */
  proposed: number
  /** Sensitive records skipped: the lane's route is not local. */
  skipped: number
  /** Records that failed on their own, each with why. */
  failed: Array<string>
  /** Why the run stopped before the end; null when it asked everyone. */
  stopped: string | null
}

type Subject = {
  id: string
  name: string
  kind: string
  question: RecheckQuestion
}

type RowFailure =
  | CompleteFailure
  | SuggestionFailure
  | SensitivityReadFailed
  | SensitivityEntityNotFound
  | RecheckQueryFailed
  | RecheckCompanyFailed

/** The sentence one record's failure is shown as. */
export function recheckMessage(failure: RowFailure | RecheckRefused): string {
  switch (failure._tag) {
    case 'RecheckRefused':
      return failure.message
    case 'RecheckQueryFailed':
      return 'Could not read the space or its companies'
    case 'RecheckCompanyFailed':
      return failure.message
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
  f._tag === 'RecheckCompanyFailed' ||
  f._tag === 'SensitivityEntityNotFound' ||
  f._tag === 'ProviderCallFailed' ||
  f._tag === 'SuggestionInvalid' ||
  f._tag === 'EntityNotFound' ||
  f._tag === 'PromptOverBudget'

/** The line `ai_run.error` carries for a run that stopped early. */
export const recheckStopLine = (why: string, asked: number, left: number) =>
  `${why}. Stopped with ${companiesWord(asked)} asked, ${String(left)} left.`

/**
 * One record's end: skipped, asked with what it wrote, or left for the next
 * press because the space or the company changed under the run.
 */
type Asked =
  | { kind: 'skipped' }
  | { kind: 'stale' }
  | { kind: 'asked'; filing: Filing | null; proposed: boolean }

export const recheckSpaceProgram = Effect.fn('recheckSpace')(function* (
  input: RecheckInput,
): Effect.fn.Return<
  RecheckResult,
  RecheckRefused | RecheckQueryFailed | RunWriteFailed
> {
  const target = yield* readSpace(input.spaceId)
  const asks = yield* candidatesOf(target.id, target.lines, input.nearMax)
  const ids = asks.map((a) => a.entityId)
  if (ids.length === 0)
    return {
      runId: null,
      asked: 0,
      added: 0,
      removed: 0,
      proposed: 0,
      skipped: 0,
      failed: [],
      stopped: null,
    }
  const live = liveLine(target.lines)
  const lineRefs = live === null ? [] : [ref.line(live.id)]
  const records = new Map(
    (yield* query(() =>
      db
        .select({
          id: entity.id,
          name: entity.canonicalName,
          kind: entity.kind,
        })
        .from(entity)
        .where(inArray(entity.id, ids)),
    )).map((r) => [r.id, r]),
  )
  const subjects: Array<Subject> = asks.map((a) => ({
    id: a.entityId,
    name: records.get(a.entityId)?.name ?? 'A record',
    kind: records.get(a.entityId)?.kind ?? 'company',
    question: a.question,
  }))

  const runId = yield* openRunProgram({
    task: recheckTask(target.label),
    entityId: target.id,
    startedBy: { type: 'user', id: input.userId },
  })
  const shared = spaceBrief(target)
  const origin = {
    kind: 'recheck' as const,
    spaceId: target.id,
    lineId: live?.id ?? null,
  }
  const addSkipped = (subject: Subject) =>
    addStepProgram(runId, {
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

  /** The record's sensitivity, or null once a sensitive record on a cloud route is stepped as skipped. */
  const skipSensitive = Effect.fn('recheck.skipSensitive')(function* (
    subject: Subject,
  ) {
    const sensitivity = yield* sensitivityFor(subject.id)
    if (sensitivity.sensitivity === 'sensitive') {
      const routed = yield* Effect.result(
        laneTargetProgram('classify', {
          sensitivity: 'sensitive',
          via: sensitivity.via,
        }),
      )
      if (routed._tag === 'Failure') {
        yield* addSkipped(subject)
        return null
      }
    }
    return sensitivity
  })

  /** A record other than a company, turned down once: a yes is a proposal. */
  const askTurnedDown = Effect.fn('recheck.askTurnedDown')(function* (
    subject: Subject,
  ): Effect.fn.Return<Asked, RowFailure | RunWriteFailed> {
    const sensitivity = yield* skipSensitive(subject)
    if (sensitivity === null) return { kind: 'skipped' }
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
      TURNED_DOWN,
      renderPrompt({ items, task: '', budgetChars: RECHECK_CONTEXT_CHARS }),
      `Does ${subject.name} belong in ${target.label}?`,
    ]
      .filter((part) => part !== '')
      .join('\n\n')
    const decided = yield* decideProgram(question, decision.yesNo, {
      caller: { type: 'user', id: input.userId },
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
      budgetChars:
        INSTRUCTIONS.length + 2 + shared.length + question.length + 1,
      instructions: INSTRUCTIONS,
      shared,
      withReason: true,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      runId,
    })
    const answer = decided.answer
    const step = (outputRef: string | null) => ({
      ...callStep(
        'classify',
        [...lineRefs, ...refs],
        decided.call,
        outputRef,
        input.jobRunId,
      ),
      subject: subject.id,
    })
    if (answer === null || !answer.pick) {
      yield* addStepProgram(runId, step(null))
      return { kind: 'asked', filing: null, proposed: false }
    }
    const said = decided.reason ?? ''
    const payload: SpaceTagPayload = {
      spaceId: target.id,
      label: target.label,
      ...(answer.confidence === undefined
        ? {}
        : { confidence: answer.confidence }),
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
    return { kind: 'asked', filing: null, proposed: true }
  })

  /**
   * A company: read as the filing chain reads it, asked one decision over
   * this space, and the answer applied to the app's own row at once. A pin
   * is left as it is; a `no` on one is a removal proposal.
   */
  const askCompany = Effect.fn('recheck.askCompany')(function* (
    subject: Subject,
  ): Effect.fn.Return<Asked, RowFailure | RunWriteFailed> {
    const sensitivity = yield* skipSensitive(subject)
    if (sensitivity === null) return { kind: 'skipped' }
    const readFailed = (cause: unknown) => new RecheckQueryFailed({ cause })
    const companyFailed = (cause: unknown) =>
      new RecheckCompanyFailed({ cause })
    const read = yield* readCompanyMaterialProgram({
      companyId: subject.id,
      excludeSensitive: yield* excludeSensitiveProgram(
        'classify',
        sensitivity.sensitivity,
      ),
    }).pipe(
      Effect.provideService(Reader, memberReader({ id: input.userId })),
      Effect.mapError(companyFailed),
    )
    if (read.onlySensitive) {
      yield* addSkipped(subject)
      return { kind: 'skipped' }
    }
    const [spaces, readAt] = yield* Effect.all([
      readLiveSpaces,
      databaseNow,
    ]).pipe(Effect.mapError(readFailed))
    // The run was opened against one criteria line: a space whose criteria
    // changed, or that left the tree, since is asked nothing more, and the
    // company stays in the next press's count.
    const here = spaces.find((sp) => sp.id === target.id)
    if (here === undefined || here.lineId !== (live?.id ?? null))
      return { kind: 'stale' }
    const refs = [
      ...lineRefs,
      ...read.mandate.map((p) => p.ref),
      ...read.material.map((p) => p.ref),
    ]
    const quiet = {
      tool: 'classify' as const,
      inputRefs: refs,
      outputRef: null,
      jobRunId: input.jobRunId ?? null,
      model: null,
      tokensIn: null,
      tokensOut: null,
      tokensCached: null,
      credentialId: null,
      subject: subject.id,
      ...questionMark(subject),
    }
    // Nothing of the company to read: nothing is asked or changed here, and
    // the filing chain's own read decides what an empty company keeps.
    if (read.material.length === 0) {
      yield* addStepProgram(runId, quiet)
      return { kind: 'asked', filing: null, proposed: false }
    }
    const filingNow = (yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            source: entitySpace.source,
            createdBy: entitySpace.createdBy,
          })
          .from(entitySpace)
          .where(
            and(
              eq(entitySpace.entityId, subject.id),
              eq(entitySpace.spaceId, target.id),
            ),
          ),
      catch: companyFailed,
    })).at(0)
    const pinned = filingNow !== undefined && !isAppRow(filingNow)
    const question = [
      sharedPart(read),
      ...(pinned ? [PINNED] : []),
      `Where does ${read.name} stand with ${target.label}?`,
    ].join('\n\n')
    const decided = yield* decideProgram(question, decision.oneOf(STRENGTHS), {
      caller: { type: 'user', id: input.userId },
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
      budgetChars:
        COMPANY_INSTRUCTIONS.length + 2 + shared.length + question.length + 1,
      instructions: COMPANY_INSTRUCTIONS,
      shared,
      withReason: true,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      runId,
    })
    const step = (outputRef: string | null, filing: Filing | null) => ({
      ...callStep('classify', refs, decided.call, outputRef, input.jobRunId),
      subject: subject.id,
      ...questionMark(subject),
      ...(filing === null ? {} : { filing }),
    })
    const answer = decided.answer
    // An answer that does not read changes nothing and proposes nothing.
    if (answer === null) {
      yield* addStepProgram(runId, step(null, null))
      return { kind: 'asked', filing: null, proposed: false }
    }
    const pick = answer.pick
    const path = pathOf(spaces, target.id)
    const lineId = lineOf(path)
    const passage = nearestPassage(read.material, path)
    const reason: PlacementReason = {
      ...(lineId === null ? {} : { lineId }),
      ...(passage === null ? {} : { passage }),
      model: decided.call.target.model,
      batchId: runId,
    }
    const applied = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx): Promise<Applied> => {
          const unchanged: Applied = {
            stale: true,
            filing: null,
            pinQuestioned: false,
            emit: null,
          }
          const state = (
            await tx.execute<{
              line_id: string | null
              space_live: boolean
              company_live: boolean
            }>(sql`
              select ${liveCriteriaId(sql`${target.id}::uuid`)} as line_id,
                exists (
                  select 1 from space s
                  join entity se on se.id = s.entity_id
                    and se.merged_into_id is null
                  where s.entity_id = ${target.id}::uuid
                    and ${liveSpaceAt(sql`s.path`)}
                ) as space_live,
                exists (
                  select 1 from entity e
                  where e.id = ${subject.id}::uuid
                    and e.merged_into_id is null
                    and e.archived_at is null
                ) as company_live
            `)
          ).rows.at(0)
          // Changed under the run since its read: nothing is written.
          if (
            state === undefined ||
            !state.space_live ||
            !state.company_live ||
            state.line_id !== (live?.id ?? null)
          )
            return unchanged
          const row = (
            await tx
              .select({
                source: entitySpace.source,
                createdBy: entitySpace.createdBy,
              })
              .from(entitySpace)
              .where(
                and(
                  eq(entitySpace.entityId, subject.id),
                  eq(entitySpace.spaceId, target.id),
                ),
              )
          ).at(0)
          const pinQuestioned =
            pick === 'no' && row !== undefined && !isAppRow(row)
          // A filing chain run that read after this one decided last; its
          // reading stands, and nothing here writes over it.
          if (await checkedSince(tx, subject.id, readAt))
            return { stale: false, filing: null, pinQuestioned, emit: null }
          let filing: Filing | null = null
          let emit: DomainEvent | null = null
          if (pick !== 'no') {
            const out = await placeByApp(tx, {
              entityId: subject.id,
              spaceId: target.id,
              strength: pick,
              reason,
              reasonExampleId: null,
              confidence: answer.confidence ?? null,
            })
            if (out.outcome === 'placed') filing = 'placed'
            if (out.outcome === 'replaced') filing = 'replaced'
            emit = out.emit
          } else if (
            row !== undefined &&
            isAppRow(row) &&
            (await unplaceByApp(tx, {
              entityId: subject.id,
              spaceId: target.id,
            }))
          )
            filing = 'removed'
          await recheckedCheck(tx, {
            companyId: subject.id,
            spaceId: target.id,
            material: read,
            spaces,
            lines: target.lines,
            readAt,
          })
          return { stale: false, filing, pinQuestioned, emit }
        }),
      catch: companyFailed,
    })
    if (applied.stale) return { kind: 'stale' }
    // Owed after the commit: a new filing's event, a removal's sensitivity.
    if (applied.emit !== null) {
      const emit = applied.emit
      yield* Effect.promise(() => emitDomainEvent(emit))
    }
    if (applied.filing === 'removed')
      yield* Effect.promise(() => restampUntagged(subject.id, target.id))
    if (!applied.pinQuestioned) {
      yield* addStepProgram(runId, step(null, applied.filing))
      return { kind: 'asked', filing: applied.filing, proposed: false }
    }
    const said = decided.reason ?? ''
    const removal: SpaceUntagPayload = {
      spaceId: target.id,
      label: target.label,
      ...(answer.confidence === undefined
        ? {}
        : { confidence: answer.confidence }),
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
      refs,
      runId,
      proposedBy: { type: 'user', id: input.userId },
    })
    yield* addStepProgram(runId, step(`suggestion:${proposed.id}`, null))
    return { kind: 'asked', filing: null, proposed: true }
  })

  let asked = 0
  let added = 0
  let removed = 0
  let proposed = 0
  let skipped = 0
  const failed: Array<string> = []
  let stopped: string | null = null
  for (const subject of subjects) {
    const one = yield* Effect.result(
      subject.kind === 'company' ? askCompany(subject) : askTurnedDown(subject),
    )
    if (one._tag === 'Success') {
      const done = one.success
      if (done.kind === 'skipped') {
        skipped += 1
        continue
      }
      // Not answered: no step, so the next press asks it again.
      if (done.kind === 'stale') continue
      asked += 1
      if (done.proposed) proposed += 1
      if (done.filing === 'placed') added += 1
      if (done.filing === 'removed') removed += 1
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

  // A stale company was not answered, so the next press asks it: it is left.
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
  return { runId, asked, added, removed, proposed, skipped, failed, stopped }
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
  /** What the run did to the space's filings, and what it left in Review. */
  | ({ state: 'done'; at: string } & RecheckTally)
  | { state: 'failed'; message: string; at: string }

type RunRead = {
  status: AiRunStatus
  error: string | null
  startedAt: Date
  steps: ReadonlyArray<{
    output_ref: string | null
    skipped?: string
    filing?: string
  }>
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
  if (run === null)
    return { state: 'done', at, added: 0, removed: 0, proposed: 0, skipped: 0 }
  if (run.status === 'failed')
    return {
      state: 'failed',
      message: run.error ?? 'The re-check stopped',
      at,
    }
  return {
    state: 'done',
    at,
    added: run.steps.filter((s) => s.filing === 'placed').length,
    removed: run.steps.filter((s) => s.filing === 'removed').length,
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
