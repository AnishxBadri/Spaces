import { Effect, Schema } from 'effect'
import type { LanguageModel } from 'ai'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { aiRun } from '@spaces/db/schema'
import { heldBack } from '@spaces/core/ai/space-propose'
import type { PriorProposal } from '@spaces/core/ai/space-propose'
import { priorSpaceProposals } from '@spaces/core/writes/suggestions/propose'
import { failStopped, runChainProgram } from '#/lib/ai/chain'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import type { RunWriteFailed } from '#/lib/ai/run'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import { FAILURE_LINES } from '#/lib/failures'
import { fitsNowhereProgram } from './fits-nowhere'
import {
  PROPOSE_SPACE_CHAIN,
  PROPOSE_SPACE_CHAIN_NAME,
} from './propose-space-chain'
import type { ProposeSpaceInput } from './propose-space-chain'

/**
 * `space.propose`'s body: the companies that fit nowhere, grouped by their
 * fingerprints, and one proposal chain run for each group no earlier
 * proposal holds back, as the member the job was sent for.
 * - With no model routed to the writing lane, nothing is proposed.
 * - A company's fingerprint is its own chunks: its description and the
 *   shared documents and notes filed on it, of the pinned embedding model.
 *   Two companies are linked when any chunk of one sits at least
 *   `GROUP_SIMILARITY_MIN` (cosine) from any chunk of the other; a group is
 *   a set of companies linked to each other directly or through others.
 *   With no embedding model, or a company with no vectors, a company is
 *   its own group.
 * - The parent is the live root whose fingerprint the group's chunks sit
 *   nearest, by the same best-pair similarity; none when no root has one.
 * - A group lists its most central company first (the highest sum of
 *   similarities to the rest), ties by id: the accept marks the first five
 *   examples in that order.
 * - A company that resolves sensitive is in no proposal: its name and
 *   material would go out on the writing lane's normal route.
 * - The cap parks a run and stops the job; the next job supersedes every
 *   parked run and reads the list again whole, so parked runs never pile up. A run that fails is counted, and the next group is
 *   still drafted.
 */

/** Cosine similarity at or above which two companies' fingerprints are linked. */
export const GROUP_SIMILARITY_MIN = 0.6

export class ProposeSpacesReadFailed extends Schema.TaggedError<ProposeSpacesReadFailed>()(
  'ProposeSpacesReadFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.spaces
}

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ProposeSpacesReadFailed({ cause }),
  })

export type ProposeSpacesInput = {
  /** The member every chain run acts for. */
  memberId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  jobRunId?: string
}

export type ProposeSpacesResult = {
  status: 'unrouted' | 'done' | 'parked'
  /** Cards opened by this job. */
  proposed: number
  /** Groups an earlier proposal held back. */
  held: number
  /** Runs that failed. */
  failed: number
  line: string
}

const UNSTORED: { status: 'failed' } = { status: 'failed' }

export type Pair = { a: string; b: string; similarity: number }

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The companies' chunks of `model`, by company: their own and those filed on them. */
const fingerprintChunks = (ids: ReadonlyArray<string>, model: string) => sql`
  select co.id as company, c.embedding
  from entity co
  join chunk c on c.embedding is not null
    and c.embedding_model = ${model}
    and c.source_kind <> 'space'
    and (
      c.entity_id = co.id
      or (
        c.source_kind in ('document', 'note')
        and exists (
          select 1 from link l
          where l.from_entity_id = c.entity_id
            and l.relation = 'tagged_in'
            and l.to_entity_id = co.id
        )
      )
    )
  where co.id in (${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})
    and not exists (
      select 1 from note pn
      where pn.entity_id = c.entity_id and pn.visibility = 'private'
    )
    and not exists (
      select 1 from document pd
      where pd.entity_id = c.entity_id and pd.visibility = 'private'
    )
`

/** Each pair of companies with vectors, by the best similarity of any two of their chunks. */
export const pairsOf = (ids: ReadonlyArray<string>, model: string) =>
  ids.length < 2
    ? Effect.succeed<Array<Pair>>([])
    : read(async () => {
        const rows = await db.execute<{
          a: string
          b: string
          similarity: number
        }>(sql`
          with mine as (${fingerprintChunks(ids, model)})
          select x.company as a, y.company as b,
                 max(1 - (x.embedding <=> y.embedding)) as similarity
          from mine x
          join mine y on x.company < y.company
          group by x.company, y.company
        `)
        return rows.rows.map((r) => ({
          a: r.a,
          b: r.b,
          similarity: Number(r.similarity),
        }))
      })

/**
 * Companies linked at `min` or above, as groups: each most central first,
 * ties by id, and the groups ordered by their first company's id. Pure.
 */
export function groupCompanies(
  ids: ReadonlyArray<string>,
  pairs: ReadonlyArray<Pair>,
  min: number = GROUP_SIMILARITY_MIN,
): Array<Array<string>> {
  const root = new Map(ids.map((id) => [id, id]))
  const find = (id: string): string => {
    let at = id
    for (let up = root.get(at); up !== undefined && up !== at;) {
      at = up
      up = root.get(at)
    }
    return at
  }
  for (const p of pairs) {
    if (p.similarity < min || !root.has(p.a) || !root.has(p.b)) continue
    const x = find(p.a)
    const y = find(p.b)
    // The lower id leads, so the groups do not move with the pairs' order.
    if (x !== y) root.set(byId(x, y) < 0 ? y : x, byId(x, y) < 0 ? x : y)
  }
  const groups = new Map<string, Array<string>>()
  for (const id of ids) {
    const g = find(id)
    groups.set(g, [...(groups.get(g) ?? []), id])
  }
  const weight = (id: string, group: ReadonlyArray<string>) =>
    pairs
      .filter(
        (p) =>
          (p.a === id && group.includes(p.b)) ||
          (p.b === id && group.includes(p.a)),
      )
      .reduce((sum, p) => sum + p.similarity, 0)
  return [...groups.values()]
    .map((group) =>
      [...group].sort(
        (a, b) => weight(b, group) - weight(a, group) || byId(a, b),
      ),
    )
    .sort((a, b) => byId(a.at(0) ?? '', b.at(0) ?? ''))
}

/** The live root the group's chunks sit nearest, or null when no root has a fingerprint. */
const nearestRoot = (group: ReadonlyArray<string>, model: string) =>
  read(async () => {
    const row = (
      await db.execute<{ id: string; name: string }>(sql`
        with mine as (${fingerprintChunks(group, model)})
        select s.entity_id as id, se.canonical_name as name
        from space s
        join entity se on se.id = s.entity_id and se.merged_into_id is null
        join chunk sc on sc.entity_id = s.entity_id
          and sc.source_kind = 'space'
          and sc.embedding is not null
          and sc.embedding_model = ${model}
        cross join mine m
        where s.parent_id is null and s.archived_at is null
        group by s.entity_id, se.canonical_name
        order by max(1 - (sc.embedding <=> m.embedding)) desc, s.entity_id
        limit 1
      `)
    ).rows.at(0)
    return row === undefined ? null : { spaceId: row.id, label: row.name }
  })

/** The proposal chain's runs the cap parked. */
const parkedRuns = read(async () => {
  const rows = await db
    .select({ id: aiRun.id })
    .from(aiRun)
    .where(
      and(eq(aiRun.task, PROPOSE_SPACE_CHAIN_NAME), eq(aiRun.status, 'parked')),
    )
    .orderBy(aiRun.id)
  return rows.map((r) => r.id)
})

const summary = (r: Omit<ProposeSpacesResult, 'line'>): string => {
  if (r.status === 'unrouted')
    return 'No model is routed to writing; no space is proposed'
  const parts = [
    `${String(r.proposed)} space${r.proposed === 1 ? '' : 's'} proposed`,
    ...(r.held > 0 ? [`${String(r.held)} held back`] : []),
    ...(r.failed > 0 ? [`${String(r.failed)} failed`] : []),
    ...(r.status === 'parked' ? ['stopped by the daily cap'] : []),
  ]
  return parts.join(' · ')
}

export const proposeSpacesProgram = Effect.fn('proposeSpaces')(function* (
  input: ProposeSpacesInput,
): Effect.fn.Return<
  ProposeSpacesResult,
  ProposeSpacesReadFailed | RunWriteFailed
> {
  const done = (r: Omit<ProposeSpacesResult, 'line'>): ProposeSpacesResult => ({
    ...r,
    line: summary(r),
  })
  const routed = yield* isLaneRoutedProgram('synthesize', null)
  if (!routed.normal)
    return done({ status: 'unrouted', proposed: 0, held: 0, failed: 0 })

  // One stopped job's runs at most: a run the cap parked drafted from a
  // list that is now stale, and this job reads it again whole.
  for (const parked of yield* parkedRuns)
    yield* failStopped(parked, 'Superseded by a newer proposal run')

  const listed = yield* fitsNowhereProgram().pipe(
    Effect.mapError((cause) => new ProposeSpacesReadFailed({ cause })),
  )
  const names = new Map<string, string>()
  for (const c of listed.companies) {
    const own = yield* sensitivityFor(c.id).pipe(
      Effect.mapError((cause) => new ProposeSpacesReadFailed({ cause })),
    )
    if (own.sensitivity === 'normal') names.set(c.id, c.name)
  }
  const ids = [...names.keys()].sort(byId)
  if (ids.length === 0)
    return done({ status: 'done', proposed: 0, held: 0, failed: 0 })

  const pin = yield* readEmbeddingPinProgram().pipe(
    Effect.mapError((cause) => new ProposeSpacesReadFailed({ cause })),
  )
  const pairs = pin === null ? [] : yield* pairsOf(ids, pin.model)
  const groups = groupCompanies(ids, pairs)
  yield* Effect.logDebug(
    `space.propose: ${String(ids.length)} companies in ${String(groups.length)} groups at similarity ${String(GROUP_SIMILARITY_MIN)}`,
  )

  const priors: Array<PriorProposal> = yield* read(() =>
    priorSpaceProposals(db),
  )
  let proposed = 0
  let held = 0
  let failed = 0
  for (const group of groups) {
    if (heldBack(group, priors)) {
      held += 1
      continue
    }
    const chainInput: ProposeSpaceInput = {
      companies: group.map((id) => ({ id, name: names.get(id) ?? id })),
      parent: pin === null ? null : yield* nearestRoot(group, pin.model),
    }
    const outcome = yield* runChainProgram(
      PROPOSE_SPACE_CHAIN,
      { member: { id: input.memberId }, entityId: null, input: chainInput },
      {
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
      },
    ).pipe(
      // The chain's input would not store: counted with the runs that failed.
      Effect.catchTag('StepFailed', () => Effect.succeed(UNSTORED)),
    )
    switch (outcome.status) {
      case 'done':
        if (outcome.output.outcome === 'proposed') {
          proposed += 1
          priors.push({ status: 'open', companies: group })
        } else if (outcome.output.outcome === 'held') held += 1
        break
      case 'parked':
        return done({ status: 'parked', proposed, held, failed })
      case 'waiting':
      case 'failed':
        failed += 1
        break
    }
  }
  return done({ status: 'done', proposed, held, failed })
})
