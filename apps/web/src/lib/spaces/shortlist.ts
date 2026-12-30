import { Effect, Schema } from 'effect'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { ref } from '@spaces/core/context/ref'
import { refusalStands } from '@spaces/core/writes/filings/write'
import { FAILURE_LINES } from '#/lib/failures'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import type { EmbeddingPinReadFailed } from '#/lib/ai/embedding-pin'

/**
 * The shortlist: the spaces worth asking a placement decision about, picked
 * by embedding. It only shortlists; the decision is a model's.
 * - A space's score is its best cosine similarity between any of its
 *   fingerprint chunks and any of the company's own chunks: the company's
 *   attribute chunks (its description) and the documents and notes filed on
 *   it. A private note or document is never read, whoever runs the chain.
 * - Only the pinned model's vectors on both sides, the rule search applies:
 *   a sensitive space or company embedded by a slot of another model is
 *   not compared.
 * - Live spaces only (not merged, neither it nor an ancestor archived), and
 *   none with a person's standing refusal of it for this company.
 * - Ties fall to the space id, never to a name.
 */

/** No embedding model is set: the caller walks the tree level by level. */
export class NoEmbedding extends Schema.TaggedError<NoEmbedding>()(
  'NoEmbedding',
  {},
) {
  override message = 'No embedding model is set'
}

export class ShortlistReadFailed extends Schema.TaggedError<ShortlistReadFailed>()(
  'ShortlistReadFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ai
}

export type ShortlistedSpace = {
  spaceId: string
  name: string
  /** Cosine similarity, 1 for the same direction. */
  score: number
  /** The citation ref of the company passage that matched best. */
  passage: string
}

/**
 * Space chunks each company chunk's index walk hands back before the space
 * filters apply; a space's fingerprint is a chunk or two, so this reaches
 * well past any shortlist's length.
 */
const INNER_LIMIT = 100

type Row = {
  space_id: string
  name: string
  distance: number
  entity_id: string
  source_kind: 'document' | 'note' | 'attribute'
  source_key: string
  idx: number
  is_memo: boolean
}

/**
 * The statement, every live space with its best distance and passage,
 * nearest first. The inner lateral is a bare `order by embedding <=> <the
 * company chunk's vector> limit n` the HNSW index walks; `source_kind` is
 * its one filter, so its caller sets `hnsw.iterative_scan` to keep walking
 * past other chunks. The model filter and the exact re-sort apply above it.
 */
export function shortlistStatement(entityId: string, model: string): SQL {
  return sql`
    with mine as (
      select c.id, c.entity_id, c.source_kind, c.source_key, c.idx,
             c.embedding
      from chunk c
      join entity e on e.id = c.entity_id and e.merged_into_id is null
      where c.embedding is not null
        and c.embedding_model = ${model}
        and c.source_kind <> 'space'
        and (
          c.entity_id = ${entityId}::uuid
          or (
            c.source_kind in ('document', 'note')
            and exists (
              select 1 from link l
              where l.from_entity_id = c.entity_id
                and l.relation = 'tagged_in'
                and l.to_entity_id = ${entityId}::uuid
            )
          )
        )
        and not exists (
          select 1 from note pn
          where pn.entity_id = c.entity_id and pn.visibility = 'private'
        )
        and not exists (
          select 1 from document pd
          where pd.entity_id = c.entity_id and pd.visibility = 'private'
        )
    ),
    near as (
      select m.id as mine_id, n.space_id, n.distance
      from mine m
      cross join lateral (
        select s.entity_id as space_id, s.embedding_model,
               s.embedding <=> m.embedding as distance
        from chunk s
        -- Compared as text so no btree serves it: the unique index's
        -- source_kind column would otherwise win the plan, read every
        -- space chunk and sort, and never walk the vector index.
        where s.source_kind::text = 'space'
        order by s.embedding <=> m.embedding
        limit ${INNER_LIMIT}
      ) n
      where n.embedding_model = ${model}
    ),
    best as (
      select distinct on (n.space_id) n.space_id, n.distance, n.mine_id
      from near n
      order by n.space_id, n.distance, n.mine_id
    )
    select b.space_id, se.canonical_name as name, b.distance,
           m.entity_id, m.source_kind, m.source_key, m.idx,
           exists (
             select 1 from note mn
             where mn.entity_id = m.entity_id and mn.kind = 'memo'
           ) as is_memo
    from best b
    join space sp on sp.entity_id = b.space_id
    join entity se on se.id = b.space_id and se.merged_into_id is null
    join mine m on m.id = b.mine_id
    where not exists (
      select 1 from space arch
      where arch.path @> sp.path and arch.archived_at is not null
    )
    order by b.distance, b.space_id
  `
}

/** The citation ref of one company chunk. */
function passageRef(r: Row): string {
  switch (r.source_kind) {
    case 'document':
      return ref.doc(r.entity_id, r.idx)
    case 'note':
      return r.is_memo ? ref.memo(r.entity_id) : ref.note(r.entity_id)
    case 'attribute':
      return ref.attr(r.entity_id, r.source_key)
  }
}

/**
 * The `limit` spaces nearest the company's own material, nearest first.
 * Embeds nothing and writes nothing: both sides are stored chunks.
 */
export const shortlistSpacesProgram = Effect.fn('shortlistSpaces')(function* (
  entityId: string,
  opts: { limit: number },
): Effect.fn.Return<
  Array<ShortlistedSpace>,
  NoEmbedding | ShortlistReadFailed | EmbeddingPinReadFailed
> {
  const pin = yield* readEmbeddingPinProgram()
  if (pin === null) return yield* new NoEmbedding()
  return yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        // pgvector ≥ 0.8: walk past chunks the `source_kind` filter drops.
        await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`)
        const rows = await tx.execute<Row>(
          shortlistStatement(entityId, pin.model),
        )
        const picked: Array<ShortlistedSpace> = []
        for (const r of rows.rows) {
          if (picked.length >= opts.limit) break
          if (await refusalStands(tx, entityId, r.space_id)) continue
          picked.push({
            spaceId: r.space_id,
            name: r.name,
            score: 1 - Number(r.distance),
            passage: passageRef(r),
          })
        }
        return picked
      }),
    catch: (cause) => new ShortlistReadFailed({ cause }),
  })
})
