import { Effect, Layer } from 'effect'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { noteWidenedSql } from '@spaces/core/writes/read/can-read-sql'
import { ContextQueryFailed } from '@spaces/core/context/errors'
import { ref } from '@spaces/core/context/ref'
import { truncate } from '@spaces/core/context/render'
import { SimilarLane } from '@spaces/core/context/similar-lane'
import type {
  SimilarCandidate,
  SimilarInput,
} from '@spaces/core/context/similar-lane'

/**
 * The judgment-memory lane: reaches sideways to what the fund decided about
 * records that read like this one, not outward from the seed.
 *
 * - Anchor: `avg(embedding)` of the record's own readable chunks (plus those
 *   of notes and documents filed on it; for a company, its deals'). canRead
 *   holds: a private note must not steer the anchor, or it leaks via ranking.
 * - Candidates: other records' deal `close_reason` chunks (any stage) and
 *   notes filed on deals passed or lost, keyed on `PASS_LOST_STAGES` option
 *   ids, never labels. `invested` is left out. The anchor set is excluded,
 *   and so is any deal whose company is an anchor: every item is another
 *   company's judgment, and says so in its text and its `otherCompany`.
 * - `canReadNoteSql` in SQL; stale-model rows skipped; sensitive chunks
 *   skipped when the assembly asks (`excludeSensitive`).
 * - No pin, no lane, and no lexical fallback: a word-overlap neighbour would
 *   be cited as a precedent nobody set. An empty lane beats a wrong one.
 */

/**
 * How far sideways is far enough: cosine distance 0.35, a first guess to
 * tune on real data. Loose enough that a reworded pass reason lands, tight
 * enough that an unrelated deal's does not. `SIMILAR_SHARE` bounds the
 * lane's cost; this bounds its reach.
 */
export const SIMILAR_MAX_DISTANCE = 0.35

/**
 * Chunks the index hands back before the record filters apply. Several
 * chunks of one note collapse into one item, and the stage and anchor
 * filters drop more, so this sits well above `SIMILAR_TOP_N`.
 */
const INNER_LIMIT = 100

/** How long a similar note's chunk may run in the item's text. */
const CHUNK_TEXT_MAX = 1200

type SimilarRow = {
  entity_id: string
  source_kind: 'note' | 'attribute'
  distance: number
  text: string
  deal_id: string
  deal_name: string
  company_id: string | null
  company_name: string | null
  stage_label: string | null
  note_title: string | null
  note_visibility: string | null
  note_author_id: string | null
  note_updated_at: string | null
  note_widened: boolean | null
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ContextQueryFailed({ cause }),
  })

const uuidArray = (ids: ReadonlyArray<string>) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`

/**
 * The `deal.stage` option ids that record a no — ours (`passed`) or theirs
 * (`lost`). The registry gives no flag that tells them from `invested` (all
 * three sit in the `closed` group), so the ids are the key; ids are fixed at
 * seed time, labels are the user's to rename.
 */
export const PASS_LOST_STAGES: ReadonlyArray<string> = ['passed', 'lost']

/**
 * A deal's stage label, when its stage is in the `closed` option group —
 * and, with `passLostOnly`, only when that stage is passed or lost. The
 * close_reason half reads it for the label alone, so it takes any closed
 * stage; the note half filters on it, so it takes pass/lost only.
 */
const terminalStageLabel = (deal: string, passLostOnly = false) => sql`(
  select o ->> 'label'
  from attribute a, jsonb_array_elements(a.options -> 'options') o
  where a.object_id = ${sql.raw(deal)}.object_id
    and a.slug = 'stage'
    and o ->> 'group' = 'closed'
    and o ->> 'id' = ${sql.raw(deal)}.values ->> 'stage'
    ${
      passLostOnly
        ? sql`and o ->> 'id' in (${sql.join(
            PASS_LOST_STAGES.map((id) => sql`${id}`),
            sql`, `,
          )})`
        : sql``
    }
  limit 1
)`

/**
 * The company a deal's `company` attribute names, as `id`/`name` columns;
 * nulls for a deal filed against none.
 */
const companyOf = (deal: string) => sql`(
  select co.id
  from link lc
  join entity co on co.id = lc.to_entity_id
    and co.kind = 'company' and co.merged_into_id is null
  where lc.from_entity_id = ${sql.raw(deal)}.id
    and lc.relation = 'references' and lc.attr_slug = 'company'
  order by co.id
  limit 1
)`

/**
 * The anchor: the mean of the record's own readable chunks, as pgvector's
 * text form, or null when it has none under the pinned model.
 */
const anchorStatement = (
  { userId, anchorIds }: SimilarInput,
  model: string,
) => sql`
  select avg(c.embedding)::text as v
  from chunk c
  join entity e on e.id = c.entity_id and e.merged_into_id is null
  where c.embedding is not null
    and c.embedding_model = ${model}
    and ${canReadNoteSql(userId)}
    and (
      c.entity_id = any(${uuidArray(anchorIds)})
      or (
        c.source_kind in ('document', 'note')
        and exists (
          select 1 from link l
          where l.from_entity_id = c.entity_id
            and l.relation = 'tagged_in'
            and l.to_entity_id = any(${uuidArray(anchorIds)})
        )
      )
    )
`

/**
 * The neighbours. The inner subquery is a bare `order by embedding <=>
 * <constant> limit n` the HNSW index can walk, with `hnsw.iterative_scan`
 * (`relaxed_order`, pgvector ≥ 0.8) so the index walks past filtered-out
 * chunks until it has `INNER_LIMIT`. The outer query re-sorts by exact
 * distance, so the relaxed order never reaches the ranking.
 */
const neighboursStatement = (
  { userId, anchorIds, excludeSensitive }: SimilarInput,
  model: string,
  anchor: string,
) => sql`
  with qv as (
    select ${anchor}::vector as v
  ),
  near as (
    select ch.entity_id, ch.source_kind, ch.idx, ch.text,
           ch.embedding <=> (select v from qv) as distance
    from chunk ch
    where ch.embedding_model = ${model}
      and (
        (ch.source_kind = 'attribute' and ch.source_key = 'close_reason')
        or ch.source_kind = 'note'
      )
      ${excludeSensitive === true ? sql`and not ch.sensitive` : sql``}
    order by ch.embedding <=> (select v from qv)
    limit ${INNER_LIMIT}
  ),
  hits as (
    -- a close_reason on another company's deal
    select c.entity_id, c.source_kind, c.idx, c.text, c.distance,
           e.id as deal_id, e.canonical_name as deal_name,
           ${companyOf('e')} as company_id,
           ${terminalStageLabel('e')} as stage_label,
           null::text as note_title, null::text as note_visibility,
           null::text as note_author_id, null::timestamptz as note_updated_at,
           null::boolean as note_widened
    from near c
    join entity e on e.id = c.entity_id and e.merged_into_id is null
      and e.archived_at is null
    where c.source_kind = 'attribute'
      and e.kind = 'deal'
      and c.distance <= ${SIMILAR_MAX_DISTANCE}
      and not (e.id = any(${uuidArray(anchorIds)}))
    union all
    -- a readable note filed on another company's deal, passed or lost
    select c.entity_id, c.source_kind, c.idx, c.text, c.distance,
           d.id, d.canonical_name, ${companyOf('d')},
           ${terminalStageLabel('d', true)},
           n.title, n.visibility::text, n.author_id, n.updated_at,
           ${noteWidenedSql(userId, 'n')}
    from near c
    join entity e on e.id = c.entity_id and e.merged_into_id is null
    join note n on n.entity_id = e.id
    join lateral (
      select d.id, d.canonical_name, d.object_id, d.values
      from link l
      join entity d on d.id = l.to_entity_id
        and d.kind = 'deal' and d.merged_into_id is null
        and d.archived_at is null
      where l.from_entity_id = e.id
        and l.relation = 'tagged_in'
        and ${terminalStageLabel('d', true)} is not null
      order by d.id
      limit 1
    ) d on true
    where c.source_kind = 'note'
      and c.distance <= ${SIMILAR_MAX_DISTANCE}
      and ${canReadNoteSql(userId)}
      and not exists (
        select 1 from link la
        where la.from_entity_id = e.id
          and la.to_entity_id = any(${uuidArray(anchorIds)})
      )
  )
  select distinct on (h.entity_id, h.source_kind)
         h.entity_id, h.source_kind, h.distance, h.text, h.deal_id,
         h.deal_name, h.company_id, co.canonical_name as company_name,
         h.stage_label, h.note_title, h.note_visibility, h.note_author_id,
         h.note_updated_at, h.note_widened
  from hits h
  left join entity co on co.id = h.company_id
  -- a judgment on an anchor's own company is its history, not a precedent
  where h.company_id is null
     or not (h.company_id = any(${uuidArray(anchorIds)}))
  order by h.entity_id, h.source_kind, h.distance, h.idx
`

/** Nearest first; equal distances by id, so the lane is deterministic. */
const byDistance = (a: SimilarRow, b: SimilarRow) =>
  a.distance - b.distance ||
  (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0)

const iso = (v: string | null): string | null =>
  v === null ? null : new Date(v).toISOString()

/**
 * The prefix every lane item's text opens with, naming the other company,
 * so a model reading the text alone cannot take it for a fact about the
 * record it asked about.
 */
const otherCompanyMark = (name: string) =>
  `Another company’s decision, not this one’s — ${name}`

function toCandidate(r: SimilarRow): SimilarCandidate {
  const stage = r.stage_label ? ` (${r.stage_label})` : ''
  const similarity = 1 - Number(r.distance)
  const text = r.text.replace(/\s+/g, ' ').trim()
  // A deal filed against no company stands for its own company.
  const otherCompany =
    r.company_id !== null && r.company_name !== null
      ? { id: r.company_id, name: r.company_name }
      : { id: r.deal_id, name: r.deal_name }
  const mark = otherCompanyMark(otherCompany.name)
  const about = otherCompany.id === r.deal_id ? [] : [otherCompany.id]
  if (r.source_kind === 'attribute')
    return {
      ref: ref.attr(r.deal_id, 'close_reason'),
      kind: 'attribute',
      text: `${mark}: close reason on ${r.deal_name}${stage}: ${text}`,
      entityIds: [r.deal_id, ...about],
      at: null,
      otherCompany,
      hop: 'similar',
      similarity,
      noteRow: null,
    }
  return {
    ref: ref.note(r.entity_id),
    kind: 'note',
    text: `${mark}: note on ${r.deal_name}${stage}: ${r.note_title ?? ''}\n${truncate(text, CHUNK_TEXT_MAX)}`,
    entityIds: [r.entity_id, r.deal_id, ...about],
    at: iso(r.note_updated_at),
    otherCompany,
    hop: 'similar',
    similarity,
    noteRow:
      r.note_visibility !== null && r.note_author_id !== null
        ? {
            entityId: r.entity_id,
            visibility: r.note_visibility,
            authorId: r.note_author_id,
            widened: r.note_widened === true,
          }
        : null,
  }
}

/**
 * The lane's candidates, nearest first, before the caller's dedupe against
 * the other lanes and the top-N cut. Empty with no pin, no anchor set, or
 * no embedded chunk on the anchor.
 */
export const similarCandidatesProgram = Effect.fn('similarCandidatesProgram')(
  function* (
    input: SimilarInput,
  ): Effect.fn.Return<Array<SimilarCandidate>, ContextQueryFailed> {
    if (input.anchorIds.length === 0) return []
    const pin = yield* readEmbeddingPinProgram().pipe(
      Effect.mapError((e) => new ContextQueryFailed({ cause: e })),
    )
    // No pin: nothing is embedded in a space anyone can compare in, and the
    // lane says nothing rather than guess by words (see the module comment).
    if (pin === null) return []

    const anchor = (yield* query(() =>
      db.execute<{ v: string | null }>(anchorStatement(input, pin.model)),
    )).rows.at(0)?.v
    if (anchor == null) return []

    const rows = yield* query(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`)
        return (
          await tx.execute<SimilarRow>(
            neighboursStatement(input, pin.model, anchor),
          )
        ).rows
      }),
    )
    return rows
      .map((r) => ({ ...r, distance: Number(r.distance) }))
      .sort(byDistance)
      .map(toCandidate)
  },
)

/**
 * The judgment-memory lane as the assembler's `SimilarLane` service: the
 * neighbours above, and the pin read `recordContextProgram` offers the mode
 * on. The one live Layer; every app caller of the assembler provides it.
 */
export const SimilarLaneLive: Layer.Layer<SimilarLane> = Layer.succeed(
  SimilarLane,
  SimilarLane.of({
    candidates: similarCandidatesProgram,
    pinned: () =>
      readEmbeddingPinProgram().pipe(
        Effect.map((pin) => pin !== null),
        Effect.mapError((e) => new ContextQueryFailed({ cause: e })),
      ),
  }),
)
