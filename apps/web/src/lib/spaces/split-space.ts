import { Effect } from 'effect'
import type { LanguageModel } from 'ai'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { aiRun } from '@spaces/db/schema'
import { SPLIT_GROUP_MIN, SPLIT_SPACE_MIN } from '@spaces/core/ai/space-split'
import {
  priorSpaceSplits,
  splitHeldBack,
} from '@spaces/core/writes/suggestions/split'
import { liveCriteria } from '@spaces/core/writes/standing/read'
import { failStopped, runChainProgram } from '#/lib/ai/chain'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import type { RunWriteFailed } from '#/lib/ai/run'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import {
  GROUP_SIMILARITY_MIN,
  ProposeSpacesReadFailed,
  groupCompanies,
  pairsOf,
} from './propose-space'
import type { Pair } from './propose-space'
import { SPLIT_SPACE_CHAIN, SPLIT_SPACE_CHAIN_NAME } from './split-space-chain'
import type { SplitSpaceInput } from './split-space-chain'

/**
 * `space.split`'s body: one crowded space's companies grouped by their
 * fingerprints, and one split chain run when a group stands apart from the
 * rest, as the member the job was sent for.
 * - Only a space holding `SPLIT_SPACE_MIN` or more live companies directly
 *   as `does` is read; pins and the app's rows count alike, adjacent ones
 *   and companies in its children do not.
 * - With no model routed to the writing lane, or no embedding model
 *   pinned, nothing is proposed.
 * - The pool is the companies of normal sensitivity with vectors of the
 *   pinned model: their names and material go out on the writing lane's
 *   normal route. Two companies' similarity is the best cosine of any
 *   chunk of one with any chunk of the other (as `space.propose` reads it).
 * - The rule (`pickSplitGroup`): companies linked at `SPLIT_LINK_MIN` or
 *   above, directly or through others, form a group. A group stands apart
 *   when it holds `SPLIT_GROUP_MIN` or more, at most half the pool, and the
 *   mean similarity of its pairs beats the mean similarity of its members
 *   to the rest of the pool by `SPLIT_MARGIN` or more. Of those, the widest
 *   margin wins, then the larger group, then the lowest company id. It
 *   reads nothing but the similarities, so the same embeddings give the
 *   same group in the same order, most central first.
 * - One open split per space; a dismissed one stands until its group has
 *   grown by half (`splitHeldBack`), checked before any model is asked and
 *   again by the proposer under the space's lock.
 * - The cap parks a run; the next job for the space supersedes it.
 */

/** Cosine similarity at or above which two companies are linked. */
export const SPLIT_LINK_MIN = GROUP_SIMILARITY_MIN

/** How far a group's own mean similarity must beat its mean to the rest. */
export const SPLIT_MARGIN = 0.2

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ProposeSpacesReadFailed({ cause }),
  })

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const pairKey = (a: string, b: string) =>
  byId(a, b) < 0 ? `${a}|${b}` : `${b}|${a}`

/** The group a split would move, with the two means that let it stand apart. */
export type SplitGroup = {
  /** Most central first, ties by id. */
  companies: Array<string>
  inside: number
  across: number
}

const mean = (xs: ReadonlyArray<number>) =>
  xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length

/**
 * The one group of `ids` that stands apart from the rest, by the rule in
 * this module's head, or null when none does. A pair absent from `pairs`
 * reads as similarity 0. Pure.
 */
export function pickSplitGroup(
  ids: ReadonlyArray<string>,
  pairs: ReadonlyArray<Pair>,
): SplitGroup | null {
  const pool = [...new Set(ids)].sort(byId)
  const inPool = new Set(pool)
  const mine = pairs.filter((p) => inPool.has(p.a) && inPool.has(p.b))
  const sim = new Map(mine.map((p) => [pairKey(p.a, p.b), p.similarity]))
  const of = (a: string, b: string) => sim.get(pairKey(a, b)) ?? 0
  const picked: Array<SplitGroup & { lowest: string }> = []
  for (const group of groupCompanies(pool, mine, SPLIT_LINK_MIN)) {
    if (group.length < SPLIT_GROUP_MIN || group.length * 2 > pool.length)
      continue
    const members = new Set(group)
    const rest = pool.filter((id) => !members.has(id))
    const inside = mean(
      group.flatMap((a, i) => group.slice(i + 1).map((b) => of(a, b))),
    )
    const across = mean(group.flatMap((a) => rest.map((b) => of(a, b))))
    if (inside - across < SPLIT_MARGIN) continue
    picked.push({
      companies: group,
      inside,
      across,
      lowest: [...group].sort(byId).at(0) ?? '',
    })
  }
  const best = picked
    .sort(
      (x, y) =>
        y.inside - y.across - (x.inside - x.across) ||
        y.companies.length - x.companies.length ||
        byId(x.lowest, y.lowest),
    )
    .at(0)
  return best === undefined
    ? null
    : { companies: best.companies, inside: best.inside, across: best.across }
}

type Crowded = {
  label: string
  criteria: string | null
  companies: Array<{ id: string; name: string }>
}

/** The live space's path, criteria and direct `does` companies by id, or null when it is not live. */
const readCrowded = (spaceId: string) =>
  read(async (): Promise<Crowded | null> => {
    const head = (
      await db.execute<{ label: string | null; criteria: string | null }>(sql`
        select (
          select string_agg(ae.canonical_name, ' / ' order by nlevel(anc.path))
          from space anc join entity ae on ae.id = anc.entity_id
          where anc.path @> s.path
        ) as label,
        ${liveCriteria(sql`s.entity_id`)} as criteria
        from space s
        join entity se on se.id = s.entity_id and se.merged_into_id is null
        where s.entity_id = ${spaceId} and s.archived_at is null
      `)
    ).rows.at(0)
    if (head === undefined) return null
    const rows = await db.execute<{ id: string; name: string }>(sql`
      select e.id, e.canonical_name as name
      from entity_space es
      join entity e on e.id = es.entity_id
      where es.space_id = ${spaceId}
        and es.strength = 'does'
        and e.kind = 'company'
        and e.merged_into_id is null
        and e.archived_at is null
    `)
    return {
      label: head.label ?? 'A space',
      criteria: head.criteria,
      companies: rows.rows.sort((a, b) => byId(a.id, b.id)),
    }
  })

/** The split chain's runs for this space the cap parked. */
const parkedRuns = (spaceId: string) =>
  read(async () => {
    const rows = await db
      .select({ id: aiRun.id })
      .from(aiRun)
      .where(
        and(
          eq(aiRun.task, SPLIT_SPACE_CHAIN_NAME),
          eq(aiRun.entityId, spaceId),
          eq(aiRun.status, 'parked'),
        ),
      )
      .orderBy(aiRun.id)
    return rows.map((r) => r.id)
  })

export type SplitSpaceJobInput = {
  /** The member the chain run acts for. */
  memberId: string
  spaceId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  jobRunId?: string
}

export type SplitSpaceResult = {
  status:
    | 'unrouted'
    | 'unembedded'
    | 'gone'
    | 'small'
    | 'none'
    | 'held'
    | 'proposed'
    | 'parked'
    | 'failed'
  /** The card this job opened, when it opened one. */
  suggestionId: string | null
  line: string
}

const LINES: Record<SplitSpaceResult['status'], string> = {
  unrouted: 'No model is routed to writing; no split is proposed',
  unembedded: 'No embedding model is set; no split is proposed',
  gone: 'The space is archived or gone',
  small: `The space holds fewer than ${String(SPLIT_SPACE_MIN)} companies; no split is proposed`,
  none: 'No group of its companies stands apart',
  held: 'An earlier split of this space holds it back',
  proposed: 'A split proposed',
  parked: 'Stopped by the daily cap',
  failed: 'The split run failed',
}

const UNSTORED: { status: 'failed' } = { status: 'failed' }

export const splitSpaceProgram = Effect.fn('splitSpace')(function* (
  input: SplitSpaceJobInput,
): Effect.fn.Return<
  SplitSpaceResult,
  ProposeSpacesReadFailed | RunWriteFailed
> {
  const done = (
    status: SplitSpaceResult['status'],
    suggestionId: string | null = null,
  ): SplitSpaceResult => ({ status, suggestionId, line: LINES[status] })
  const routed = yield* isLaneRoutedProgram('synthesize', null)
  if (!routed.normal) return done('unrouted')

  // A run the cap parked read a space that has moved on since.
  for (const parked of yield* parkedRuns(input.spaceId))
    yield* failStopped(parked, 'Superseded by a newer split run')

  const crowded = yield* readCrowded(input.spaceId)
  if (crowded === null) return done('gone')
  if (crowded.companies.length < SPLIT_SPACE_MIN) return done('small')
  const pin = yield* readEmbeddingPinProgram().pipe(
    Effect.mapError((cause) => new ProposeSpacesReadFailed({ cause })),
  )
  if (pin === null) return done('unembedded')

  const names = new Map<string, string>()
  for (const c of crowded.companies) {
    const own = yield* sensitivityFor(c.id).pipe(
      Effect.mapError((cause) => new ProposeSpacesReadFailed({ cause })),
    )
    if (own.sensitivity === 'normal') names.set(c.id, c.name)
  }
  const pairs = yield* pairsOf([...names.keys()], pin.model)
  // Only companies with vectors are in the pool: pairsOf pairs every two.
  const pooled = new Set(pairs.flatMap((p) => [p.a, p.b]))
  const group = pickSplitGroup([...pooled], pairs)
  yield* Effect.logDebug(
    `space.split: ${String(crowded.companies.length)} companies, ${String(pooled.size)} pooled, ${group === null ? 'no group' : `a group of ${String(group.companies.length)} at ${group.inside.toFixed(3)} inside, ${group.across.toFixed(3)} across`}`,
  )
  if (group === null) return done('none')
  if (
    splitHeldBack(
      group.companies,
      yield* read(() => priorSpaceSplits(db, input.spaceId)),
    )
  )
    return done('held')

  const chainInput: SplitSpaceInput = {
    parent: {
      spaceId: input.spaceId,
      label: crowded.label,
      criteria: crowded.criteria,
    },
    companies: group.companies.map((id) => ({
      id,
      name: names.get(id) ?? id,
    })),
  }
  const outcome = yield* runChainProgram(
    SPLIT_SPACE_CHAIN,
    {
      member: { id: input.memberId },
      entityId: input.spaceId,
      input: chainInput,
    },
    {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
    },
  ).pipe(
    // The chain's input would not store: reported as a failed run.
    Effect.catchTag('StepFailed', () => Effect.succeed(UNSTORED)),
  )
  switch (outcome.status) {
    case 'done':
      return outcome.output.outcome === 'proposed'
        ? done('proposed', outcome.output.suggestionId)
        : outcome.output.outcome === 'held'
          ? done('held')
          : done('none')
    case 'parked':
      return done('parked')
    case 'waiting':
    case 'failed':
      return done('failed')
  }
})
