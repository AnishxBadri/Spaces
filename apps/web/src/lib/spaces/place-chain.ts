import { createHash } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, entitySpace, space, suggestion } from '@spaces/db/schema'
import type { PlacementReason } from '@spaces/db/schema'
import { decision } from '@spaces/core/ai/decision'
import type { ResolvedSensitivity } from '@spaces/core/ai/sensitivity'
import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import {
  Decider,
  Reader,
  StepFailed,
  Writer,
  chain,
  step,
} from '@spaces/core/chain/step'
import type { ChainDef, DecideStepOptions } from '@spaces/core/chain/step'
import { parseRef, ref } from '@spaces/core/context/ref'
import type { RankedItem } from '@spaces/core/context/rank'
import type { ContextItem, ContextKind } from '@spaces/core/context/types'
import { chunk as cutChunks } from '@spaces/core/documents/chunk'
import { detectFormat } from '@spaces/core/documents/extract'
import { PLACEMENT_MATERIAL_SLUG } from '@spaces/core/writes/attributes/values'
import {
  checkMatches,
  checkedSince,
  readPlacementCheck,
  recordPlacementCheck,
} from '@spaces/core/writes/filings/check'
import {
  isAppRow,
  placeByApp,
  refusalStands,
  unplaceByApp,
} from '@spaces/core/writes/filings/write'
import type { PlacementStrength } from '@spaces/core/writes/filings/write'
import { liveCriteria, liveCriteriaId } from '@spaces/core/writes/standing/read'
import type { DomainEvent } from '@spaces/sdk'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import { noteEmbedText } from '#/lib/ai/embed-source'
import { renderPrompt } from '#/lib/ai/prompt'
import {
  PICKS_PER_LEVEL,
  WALK_INSTRUCTIONS,
  buildTree,
  leadsSomewhere,
  oneLine,
  rankEnds,
  walkTreeProgram,
} from '#/lib/ai/space-walk'
import type { TreeSpace } from '#/lib/ai/space-walk'
import { drainEventsProgram } from '#/lib/events/emit'
import { liveSpaceSql } from './live'
import { shortlistSpacesProgram } from './shortlist'
import { restampUntagged } from './tag'

/**
 * The filing chain: the app places a company in the spaces its own material
 * fits, as `ai` rows through the one filings writer.
 * - `read` (fetch): the company's description and the documents and notes
 *   filed on it, as the chain's member reads them, a private note or
 *   document never; the mandate; the live tree; the company's filings and
 *   standing refusals; the embedding shortlist; the two hashes. With both
 *   hashes as the last check left them, every later step passes through.
 *   With nothing to read only because a cloud route may not read it, the
 *   company is left as it stands and no check is written.
 * - `shortlist` (decide): with no embedding model, material the shortlist
 *   cannot see as it stands (a source whose chunks are not cut from its
 *   present text, or carry no vector of the pinned model), or a live space
 *   with no fingerprint yet, the level walk picks the candidates. The spaces the app already placed the
 *   company in are always asked again, so a `no` can take one back.
 * - `decide` (decide): one decision over every candidate, each shown with
 *   its path and the criteria of itself and the spaces above it, the
 *   mandate first: `does`, `adjacent` or `no`.
 * - `act`: a row for each `does` and `adjacent`, the app's own row taken
 *   back for each `no`, and the check, in one transaction. A pin is never
 *   asked about or touched; a standing refusal is skipped by the writer. A
 *   run whose read is older than the company's check writes nothing.
 * An answer in no shape to read fails the run, so nothing is recorded and
 * the next trigger asks again.
 */

/** The company's material read once and shared by every call of a run. */
export const PLACE_CONTEXT_CHARS = 10_000
/** At most this many spaces asked about beside the app's own placements. */
export const PLACE_CANDIDATES_MAX = 5
/** Enough that the assembler drops none of the company's own material. */
const READ_WHOLE_CHARS = 1_000_000
/** A document's chunks read when its rows are not cut yet, as the assembler's. */
const CHUNKS_PER_DOC = 12

export const PLACE_CHAIN_NAME = 'Place a company'

// ---------- what the steps hand on ----------

const Via = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('own') }),
  Schema.Struct({ kind: Schema.Literal('space'), name: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('binding'),
    name: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal('default') }),
])

const Sensitivity = Schema.Union([
  Schema.Struct({ sensitivity: Schema.Literal('normal') }),
  Schema.Struct({ sensitivity: Schema.Literal('sensitive'), via: Via }),
])

/** One block the decision reads, by its citation ref. */
const Passage = Schema.Struct({ ref: Schema.String, text: Schema.String })
type Passage = typeof Passage.Type

const SpaceNode = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  name: Schema.String,
  label: Schema.String,
  criteria: Schema.NullOr(Schema.String),
  /** The live criteria line's id, the one a placement names. */
  lineId: Schema.NullOr(Schema.String),
})
type SpaceNode = typeof SpaceNode.Type

const Candidate = Schema.Struct({
  spaceId: Schema.String,
  /** The company passage the shortlist matched best, when it ran. */
  passage: Schema.NullOr(Schema.String),
  /** The space's example nearest that passage, when one was nearer than the space. */
  exampleId: Schema.NullOr(Schema.String),
})
type Candidate = typeof Candidate.Type

export const PlaceInput = Schema.Struct({
  companyId: Schema.String,
  /** The classify route is not local: sensitive chunks stay out of the read. */
  excludeSensitive: Schema.Boolean,
})
export type PlaceInput = typeof PlaceInput.Type

const Read = Schema.Struct({
  companyId: Schema.String,
  name: Schema.String,
  /** Set when the run asks nothing: the hashes match, or there is nothing to read. */
  skip: Schema.NullOr(
    Schema.Literals(['unchanged', 'no_material', 'sensitive']),
  ),
  /** When the read was made, by the database's clock: a newer check wins. */
  readAt: Schema.String,
  materialHash: Schema.NullOr(Schema.String),
  criteriaHash: Schema.NullOr(Schema.String),
  sensitivity: Sensitivity,
  mandate: Schema.Array(Passage),
  material: Schema.Array(Passage),
  /** Walking: every live space. Shortlisted: the candidates and their ancestors. */
  spaces: Schema.Array(SpaceNode),
  /** Spaces never asked about: a pin, or a person's standing refusal. */
  blocked: Schema.Array(
    Schema.Struct({ spaceId: Schema.String, why: Schema.String }),
  ),
  /** The spaces the app placed the company in before this run. */
  appRows: Schema.Array(Schema.String),
  /** Null until the walk picks them. */
  candidates: Schema.NullOr(Schema.Array(Candidate)),
})
type Read = typeof Read.Type

const Answer = Schema.Struct({
  spaceId: Schema.String,
  strength: Schema.Literals(['does', 'adjacent', 'no']),
  confidence: Schema.NullOr(Schema.Number),
})
type Answer = typeof Answer.Type

const Decided = Schema.Struct({
  ...Read.fields,
  answers: Schema.Array(Answer),
  /** The model that decided; null when nothing was asked. */
  model: Schema.NullOr(Schema.String),
})
type Decided = typeof Decided.Type

export const PlaceOutput = Schema.Struct({
  outcome: Schema.Literals([
    'placed',
    'no_match',
    'no_material',
    'unchanged',
    'sensitive',
    'superseded',
  ]),
  /** The spaces this run placed the company in, or rewrote its placement in. */
  placed: Schema.Array(
    Schema.Struct({ spaceId: Schema.String, name: Schema.String }),
  ),
  /** The spaces this run took the app's own placement back from. */
  removed: Schema.Array(Schema.String),
})
export type PlaceOutput = typeof PlaceOutput.Type

// ---------- reading ----------

const readFailed = () =>
  new StepFailed({ message: 'Could not read the company or the space tree' })

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: readFailed })

const sha = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Ordered by code unit, never by collation: a hash must not move with a locale. */
const byRef = (a: Passage, b: Passage) =>
  a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0

/** What was read of the company: every passage, in ref order. */
export const materialHash = (material: ReadonlyArray<Passage>): string =>
  sha([...material].sort(byRef).map((p) => [p.ref, p.text]))

/**
 * What the company was read against: the mandate, and every live space (its
 * id, parent, path and live line). Never how the candidates were chosen, so
 * a run that walked and one that shortlisted the same tree hash alike.
 */
export const criteriaHash = (c: {
  mandate: ReadonlyArray<Passage>
  spaces: ReadonlyArray<SpaceNode>
}): string =>
  sha({
    mandate: [...c.mandate].sort(byRef).map((p) => [p.ref, p.text]),
    spaces: [...c.spaces]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) => [s.id, s.parentId, s.label, s.lineId]),
  })

/** The filed sources among `ids` that are shared: a private one is never material. */
const filedShared = (companyId: string, ids: ReadonlyArray<string>) =>
  ids.length === 0
    ? Effect.succeed(new Set<string>())
    : read(async () => {
        const rows = await db.execute<{ id: string }>(sql`
          select distinct l.from_entity_id as id
          from link l
          where l.relation = 'tagged_in'
            and l.to_entity_id = ${companyId}::uuid
            and l.from_entity_id in (${sql.join(
              ids.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
            and not exists (
              select 1 from note n
              where n.entity_id = l.from_entity_id and n.visibility = 'private'
            )
            and not exists (
              select 1 from document d
              where d.entity_id = l.from_entity_id and d.visibility = 'private'
            )
        `)
        return new Set(rows.rows.map((r) => r.id))
      })

type UncutDocument = {
  id: string
  label: string
  kind: string
  text: string
  filename: string | null
  mime: string | null
}

/**
 * Shared documents filed on the company whose text is extracted and not cut
 * into chunks yet: extraction sends this run before the embed job cuts
 * them, so their text is cut here, as the embed job will cut it.
 */
const uncutDocuments = (companyId: string) =>
  read(async () => {
    const rows = await db.execute<UncutDocument>(sql`
      select d.entity_id as id, coalesce(d.filename, e.canonical_name) as label,
             d.kind::text as kind, d.extracted_text as text, d.filename, d.mime
      from link l
      join document d on d.entity_id = l.from_entity_id
      join entity e on e.id = d.entity_id and e.merged_into_id is null
      where l.relation = 'tagged_in'
        and l.to_entity_id = ${companyId}::uuid
        and d.visibility = 'shared'
        and d.extraction_status = 'done'
        and coalesce(btrim(d.extracted_text), '') <> ''
        and not exists (
          select 1 from chunk c
          where c.entity_id = d.entity_id and c.source_kind = 'document'
        )
      order by d.entity_id
    `)
    return rows.rows
  })

/** Every live space with its live criteria line, parents before children. */
const readSpaces = read(async (): Promise<Array<SpaceNode>> => {
  const rows = await db
    .select({
      id: space.entityId,
      parentId: space.parentId,
      path: space.path,
      name: entity.canonicalName,
      criteria: liveCriteria(space.entityId),
      lineId: liveCriteriaId(space.entityId),
    })
    .from(space)
    .innerJoin(entity, eq(entity.id, space.entityId))
    .where(and(isNull(entity.mergedIntoId), liveSpaceSql))
    .orderBy(asc(space.path))
  const nameAt = new Map(rows.map((r) => [r.path, r.name]))
  return rows.map((r) => {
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
      lineId: r.lineId,
    }
  })
})

/** The company's filings: its pins and the app's own rows. */
const readFilings = (companyId: string) =>
  read(async () => {
    const rows = await db
      .select({
        spaceId: entitySpace.spaceId,
        source: entitySpace.source,
        createdBy: entitySpace.createdBy,
      })
      .from(entitySpace)
      .where(eq(entitySpace.entityId, companyId))
    return {
      pins: rows.filter((r) => !isAppRow(r)).map((r) => r.spaceId),
      appRows: rows.filter(isAppRow).map((r) => r.spaceId),
    }
  })

/** The spaces a person's refusal still keeps the company out of. */
const readRefused = (companyId: string) =>
  read(() =>
    db.transaction(async (tx) => {
      const rows = await tx
        .select({ payload: suggestion.payload })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.entityId, companyId),
            eq(suggestion.kind, 'space_tag'),
            eq(suggestion.status, 'rejected'),
          ),
        )
      const spaceIds = [
        ...new Set(
          rows.flatMap((r) => {
            const p = readSpaceTagPayload(r.payload)
            return p === null ? [] : [p.spaceId]
          }),
        ),
      ]
      const refused: Array<string> = []
      for (const id of spaceIds)
        if (await refusalStands(tx, companyId, id)) refused.push(id)
      return refused
    }),
  )

/**
 * The material that fits `budget`, in an order that depends on nothing but
 * the material: the description first, then one passage of each document
 * and note (by ref) before any one's second, each whole or left out.
 */
export function cutMaterial(
  passages: ReadonlyArray<Passage>,
  budget: number,
): Array<Passage> {
  const groups = new Map<string, Array<Passage>>()
  for (const p of passages) {
    const key = sourceOf(p.ref) ?? p.ref
    groups.set(key, [...(groups.get(key) ?? []), p])
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const own = (k: string) => (k.includes(':attribute:') ? 0 : 1)
    return own(a) - own(b) || (a < b ? -1 : a > b ? 1 : 0)
  })
  const ordered = interleave(
    keys.map((k) => [...(groups.get(k) ?? [])].sort(byPlace)),
  )
  const out: Array<Passage> = []
  let used = 0
  for (const p of ordered) {
    if (used + p.text.length > budget) continue
    out.push(p)
    used += p.text.length
  }
  return out
}

/** A document's chunks by their index; any other passage is its source's only one. */
const byPlace = (a: Passage, b: Passage) => {
  const at = (p: Passage) => {
    const parsed = parseRef(p.ref)
    return parsed?.kind === 'doc' ? parsed.idx : 0
  }
  return at(a) - at(b)
}

/** The first of each list, then the second of each, and so on. */
function interleave<T>(lists: ReadonlyArray<ReadonlyArray<T>>): Array<T> {
  const out: Array<T> = []
  const longest = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < longest; i++)
    for (const l of lists) {
      const item = l.at(i)
      if (item !== undefined) out.push(item)
    }
  return out
}

/** The chunk source a material ref was cut from, keyed as `entity:kind:key`. */
function sourceOf(r: string): string | null {
  const parsed = parseRef(r)
  if (parsed === null) return null
  switch (parsed.kind) {
    case 'attr':
      return `${parsed.entityId}:attribute:${parsed.slug}`
    case 'note':
    case 'memo':
      return `${parsed.entityId}:note:`
    case 'doc':
      return `${parsed.entityId}:document:`
    default:
      return null
  }
}

type SourceRow = {
  entity_id: string
  kind: string
  values: Record<string, unknown> | null
  title: string | null
  body_md: string | null
  extracted_text: string | null
  filename: string | null
  mime: string | null
}

type StoredChunk = {
  source: string
  idx: number
  text: string
  vectored: boolean
}

/**
 * Whether the shortlist would compare what was read: every source of the
 * material has its chunks cut from its text as it stands now, each with a
 * vector of `model`. A source edited since its chunks were cut (its embed
 * job not yet run) is stale, and a stale vector would shortlist from old
 * text, so the caller walks instead.
 */
const allCurrent = (material: ReadonlyArray<Passage>, model: string) => {
  const wanted = new Set(material.flatMap((p) => sourceOf(p.ref) ?? []))
  const ids = [...new Set([...wanted].map((s) => s.slice(0, s.indexOf(':'))))]
  if (ids.length === 0) return Effect.succeed(false)
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )
  return read(async () => {
    const sources = await db.execute<SourceRow>(sql`
      select e.id as entity_id, e.kind::text as kind, e.values,
             n.title, n.body_md, d.extracted_text, d.filename, d.mime
      from entity e
      left join note n on n.entity_id = e.id
      left join document d on d.entity_id = e.id
      where e.id in (${list})
    `)
    const stored = await db.execute<StoredChunk>(sql`
      select c.entity_id::text || ':' || c.source_kind::text || ':' || c.source_key as source,
             c.idx, c.text,
             (c.embedding is not null and c.embedding_model = ${model}) as vectored
      from chunk c
      where c.entity_id in (${list}) and c.source_kind <> 'space'
      order by c.entity_id, c.source_kind, c.source_key, c.idx
    `)
    const byId = new Map(sources.rows.map((r) => [r.entity_id, r]))
    const textNow = (source: string): Array<string> | null => {
      const [id = '', kind, key = ''] = source.split(':')
      const row = byId.get(id)
      if (row === undefined) return null
      switch (kind) {
        case 'attribute': {
          const value = row.values?.[key]
          const text = typeof value === 'string' ? value.trim() : ''
          return text === '' ? [] : cutChunks(text, 'text').map((c) => c.text)
        }
        case 'note': {
          const text = noteEmbedText(row.title ?? '', row.body_md ?? '')
          return text === '' ? [] : cutChunks(text, 'text').map((c) => c.text)
        }
        case 'document': {
          const text = row.extracted_text ?? ''
          if (text.trim() === '') return []
          const format = detectFormat(row.filename, row.mime) ?? 'text'
          return cutChunks(text, format).map((c) => c.text)
        }
        default:
          return null
      }
    }
    return [...wanted].every((source) => {
      const expected = textNow(source)
      const have = stored.rows.filter((c) => c.source === source)
      return (
        expected !== null &&
        expected.length > 0 &&
        have.length === expected.length &&
        have.every(
          (c, i) => c.vectored && c.idx === i && c.text === expected[i],
        )
      )
    })
  })
}

/**
 * Whether a live space has no fingerprint the shortlist can use yet: no
 * `space` chunk with a vector of the pinned model, as before its embed job
 * has run or after it failed (a space just made, by hand or by accepting a
 * proposal). The shortlist cannot see such a space, so the caller walks
 * the tree instead; otherwise the run would find no match under a criteria
 * hash that already holds the space, and never ask again. A sensitive
 * space's chunks carry no vector by design and count as made.
 */
const anyUnfingerprinted = (model: string) =>
  read(async () => {
    const rows = await db.execute<{ missing: boolean }>(sql`
    select exists (
      select 1
      from space s
      join entity e on e.id = s.entity_id and e.merged_into_id is null
      where not exists (
          select 1 from space arch
          where arch.path @> s.path and arch.archived_at is not null
        )
        and not exists (
          select 1 from chunk c
          where c.entity_id = s.entity_id and c.source_kind = 'space'
            -- A chunk the shortlist can see (a vector of the pinned model),
            -- or one it never will (a sensitive space, kept off cloud
            -- embedders by design). Rows whose embed failed carry no vector
            -- and do not count, so the walk runs until the retry lands.
            and (c.sensitive or (c.embedding is not null and c.embedding_model = ${model}))
        )
    ) as missing
  `)
    return rows.rows.at(0)?.missing === true
  })

/** The chunk filter for a passage ref's own source, for its vector. */
function passageChunks(passage: string) {
  const parsed = parseRef(passage)
  if (parsed === null) return null
  switch (parsed.kind) {
    case 'attr':
      return sql`p.entity_id = ${parsed.entityId}::uuid and p.source_kind = 'attribute' and p.source_key = ${parsed.slug}`
    case 'note':
    case 'memo':
      return sql`p.entity_id = ${parsed.entityId}::uuid and p.source_kind = 'note'`
    case 'doc':
      return sql`p.entity_id = ${parsed.entityId}::uuid and p.source_kind = 'document' and p.idx = ${parsed.idx}`
    default:
      return null
  }
}

/**
 * The space's example company whose own chunks sit nearest the passage the
 * shortlist matched, when it sits at least as near as the space's own
 * fingerprint did; else null. Ties fall to the example's id.
 */
const nearestExample = (
  spaceId: string,
  passage: string,
  spaceDistance: number,
  model: string,
) => {
  const own = passageChunks(passage)
  if (own === null) return Effect.succeed(null)
  return read(async () => {
    const row = (
      await db.execute<{ example_id: string; distance: number }>(sql`
        select es.entity_id as example_id,
               min(c.embedding <=> p.embedding) as distance
        from entity_space es
        join chunk c on c.entity_id = es.entity_id
          and c.source_kind <> 'space'
          and c.embedding is not null
          and c.embedding_model = ${model}
        join chunk p on ${own}
          and p.embedding is not null
          and p.embedding_model = ${model}
        where es.space_id = ${spaceId}::uuid and es.is_example
        group by es.entity_id
        order by distance, es.entity_id
        limit 1
      `)
    ).rows.at(0)
    return row !== undefined && Number(row.distance) <= spaceDistance
      ? row.example_id
      : null
  })
}

/** The path of a space, root first, as the stored nodes hold it. */
function pathOf(
  spaces: ReadonlyArray<SpaceNode>,
  id: string,
): Array<SpaceNode> {
  const byId = new Map(spaces.map((s) => [s.id, s]))
  const out: Array<SpaceNode> = []
  let at: SpaceNode | undefined = byId.get(id)
  while (at !== undefined) {
    out.unshift(at)
    at = at.parentId === null ? undefined : byId.get(at.parentId)
  }
  return out
}

/** Each candidate and every space above it, in the tree's order. */
function chainsOf(
  spaces: ReadonlyArray<SpaceNode>,
  ids: ReadonlyArray<string>,
): Array<SpaceNode> {
  const keep = new Set<string>()
  for (const id of ids) for (const s of pathOf(spaces, id)) keep.add(s.id)
  return spaces.filter((s) => keep.has(s.id))
}

/** The database's clock now, as an ISO instant to the microsecond. */
const databaseNow = read(async () => {
  const row = (
    await db.execute<{ at: string }>(
      sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at`,
    )
  ).rows.at(0)
  if (row === undefined) throw new Error('the clock read returned nothing')
  return row.at
})

/** Whether a shared document filed on the company has chunks stamped sensitive. */
const sensitiveFiledChunks = (companyId: string) =>
  read(async () => {
    const rows = await db.execute<{ hit: boolean }>(sql`
      select exists (
        select 1
        from link l
        join document d on d.entity_id = l.from_entity_id
        join chunk c on c.entity_id = d.entity_id
          and c.source_kind = 'document' and c.sensitive
        where l.relation = 'tagged_in'
          and l.to_entity_id = ${companyId}::uuid
          and d.visibility = 'shared'
      ) as hit
    `)
    return rows.rows.at(0)?.hit === true
  })

const asSensitivity = (s: ResolvedSensitivity): typeof Sensitivity.Type => s

/**
 * What is read of a company, as the chain's member reads it: its
 * description and the shared documents and notes filed on it, cut to
 * `budget` in an order that depends on nothing but the material, and the
 * mandate beside it. `excluded` counts the uncut documents left out as
 * sensitive.
 */
export const readCompanyMaterialProgram = Effect.fn('place.readMaterial')(
  function* (input: PlaceInput, budget: number = PLACE_CONTEXT_CHARS) {
    const reader = yield* Reader
    // Read whole and cut here: the assembler's cut moves with the record's
    // filings, peers and history, and the material must not move when the
    // company is placed, or a second run would ask again.
    const context = yield* reader.context(input.companyId, {
      audience: 'shared',
      budgetChars: READ_WHOLE_CHARS,
      excludeSensitive: input.excludeSensitive,
    })
    const seed = context.seed
    if (seed.kind !== 'company')
      return yield* new StepFailed({ message: 'Only a company is placed' })
    const sensitivity = asSensitivity(yield* reader.sensitivity(seed.id))

    const mandate = context.items
      .filter((i) => i.kind === 'mandate')
      .map((i) => ({ ref: i.ref, text: i.text }))
    const sources = context.items.flatMap(
      (i): Array<{ item: RankedItem; filed: string | null }> => {
        const parsed = parseRef(i.ref)
        if (parsed === null) return []
        switch (parsed.kind) {
          case 'attr':
            return parsed.entityId === seed.id &&
              parsed.slug === PLACEMENT_MATERIAL_SLUG
              ? [{ item: i, filed: null }]
              : []
          case 'doc':
          case 'note':
          case 'memo':
            return i.hop === 1 ? [{ item: i, filed: parsed.entityId }] : []
          default:
            return []
        }
      },
    )
    const shared = yield* filedShared(seed.id, [
      ...new Set(sources.flatMap((s) => s.filed ?? [])),
    ])
    const found: Array<Passage> = sources
      .filter((s) => s.filed === null || shared.has(s.filed))
      .map((s) => ({ ref: s.item.ref, text: s.item.text }))
    let excluded = 0
    for (const d of yield* uncutDocuments(seed.id)) {
      if (input.excludeSensitive) {
        const own = yield* reader.sensitivity(d.id)
        if (own.sensitivity === 'sensitive') {
          excluded += 1
          continue
        }
      }
      const format = detectFormat(d.filename, d.mime) ?? 'text'
      for (const c of cutChunks(d.text, format).slice(0, CHUNKS_PER_DOC))
        found.push({
          ref: ref.doc(d.id, c.idx),
          text: `${d.label} [${d.kind}] p.${String(c.idx + 1)}: ${c.text}`,
        })
    }
    const material = cutMaterial(found, budget)
    return {
      seed: { id: seed.id, name: seed.name },
      sensitivity,
      mandate,
      material,
      excluded,
    }
  },
)

/**
 * The read step's body: what the company is, what the run would be asked
 * against, and whether the last check already asked exactly that.
 */
export const readPlacementProgram = Effect.fn('place.read')(function* (
  input: PlaceInput,
): Effect.fn.Return<Read, StepFailed, Reader> {
  const { seed, sensitivity, mandate, material, excluded } =
    yield* readCompanyMaterialProgram(input)

  const [last, readAt] = yield* Effect.all([
    read(() => readPlacementCheck(db, seed.id)),
    databaseNow,
  ])
  const base = {
    companyId: seed.id,
    name: seed.name,
    readAt,
    sensitivity,
    mandate,
    material,
  }
  if (material.length === 0) {
    const nothing = {
      ...base,
      spaces: [],
      blocked: [],
      appRows: (yield* readFilings(seed.id)).appRows,
      candidates: [],
    }
    // Nothing to read only because this route may not read it: the
    // company is left as it stands, and no check says it is unfiled.
    if (
      input.excludeSensitive &&
      (excluded > 0 || (yield* sensitiveFiledChunks(seed.id)))
    )
      return {
        ...nothing,
        materialHash: null,
        criteriaHash: null,
        skip: 'sensitive',
      }
    const hashes = { materialHash: null, criteriaHash: null }
    return {
      ...nothing,
      ...hashes,
      skip: checkMatches(last, hashes) ? 'unchanged' : 'no_material',
    }
  }

  const [spaces, filings, refused] = yield* Effect.all([
    readSpaces,
    readFilings(seed.id),
    readRefused(seed.id),
  ])
  const live = new Set(spaces.map((s) => s.id))
  const labelOf = new Map(spaces.map((s) => [s.id, s.label]))
  const blocked = [
    ...filings.pins.map((id) => ({
      spaceId: id,
      why: `${labelOf.get(id) ?? 'A space'} is filed by a person already`,
    })),
    ...refused
      .filter((id) => !filings.pins.includes(id))
      .map((id) => ({
        spaceId: id,
        why: `${labelOf.get(id) ?? 'A space'} was turned down for it`,
      })),
  ]
  const appRows = filings.appRows.filter((id) => live.has(id))
  const hashes = {
    materialHash: materialHash(material),
    criteriaHash: criteriaHash({ mandate, spaces }),
  }
  const rest = { ...base, ...hashes, blocked, appRows }
  if (checkMatches(last, hashes))
    return { ...rest, skip: 'unchanged', spaces: [], candidates: [] }

  const pin = yield* readEmbeddingPinProgram().pipe(Effect.mapError(readFailed))
  const shortlisted =
    pin !== null &&
    (yield* allCurrent(material, pin.model)) &&
    !(yield* anyUnfingerprinted(pin.model))
      ? yield* shortlistSpacesProgram(seed.id, {
          limit: PLACE_CANDIDATES_MAX + filings.pins.length,
        }).pipe(Effect.mapError(readFailed))
      : null
  if (shortlisted === null || pin === null)
    return { ...rest, skip: null, spaces, candidates: null }

  const pinned = new Set(filings.pins)
  const picked = shortlisted
    .filter((s) => !pinned.has(s.spaceId) && live.has(s.spaceId))
    .slice(0, PLACE_CANDIDATES_MAX)
  const candidates: Array<Candidate> = []
  for (const s of picked)
    candidates.push({
      spaceId: s.spaceId,
      passage: s.passage,
      exampleId: yield* nearestExample(
        s.spaceId,
        s.passage,
        1 - s.score,
        pin.model,
      ),
    })
  for (const id of appRows)
    if (!candidates.some((c) => c.spaceId === id))
      candidates.push({ spaceId: id, passage: null, exampleId: null })
  return {
    ...rest,
    skip: null,
    spaces: chainsOf(
      spaces,
      candidates.map((c) => c.spaceId),
    ),
    candidates,
  }
})

// ---------- asking ----------

const kindOfRef = (r: string): ContextKind => {
  switch (parseRef(r)?.kind) {
    case 'mandate':
      return 'mandate'
    case 'attr':
      return 'attribute'
    case 'memo':
      return 'memo'
    case 'note':
      return 'note'
    default:
      return 'doc_chunk'
  }
}

/** The mandate first, then the company’s material, in reading order. */
function sharedPart(r: Read): string {
  const items: Array<ContextItem> = [...r.mandate, ...r.material].map((p) => ({
    ref: p.ref,
    kind: kindOfRef(p.ref),
    text: p.text,
    entityIds: [r.companyId],
    at: null,
  }))
  return [
    `The company: ${r.name}`,
    renderPrompt({ items, task: '', budgetChars: PLACE_CONTEXT_CHARS }),
  ]
    .filter((part) => part !== '')
    .join('\n\n')
}

/** The options every decision of the run shares. */
function askOptions(
  r: Read,
  instructions: string,
  shared: string,
  subject: string,
): DecideStepOptions {
  return {
    sensitivity: r.sensitivity,
    // The instructions, the shared context and the whole subject: the
    // context is already cut to its share, and no question is cut again.
    budgetChars: instructions.length + 2 + shared.length + subject.length + 1,
    instructions,
    shared,
  }
}

const walkStep = step.decide('shortlist', { input: Read, output: Read }, (r) =>
  Effect.gen(function* () {
    if (r.skip !== null || r.candidates !== null) return r
    const asApp = (ids: ReadonlyArray<string>): Array<Candidate> =>
      ids.map((spaceId) => ({ spaceId, passage: null, exampleId: null }))
    const tree = buildTree(r.spaces)
    const blocked = new Map(r.blocked.map((b) => [b.spaceId, b.why]))
    const whyNot = (s: TreeSpace) => blocked.get(s.id) ?? null
    const leads = leadsSomewhere(tree, (s) => whyNot(s) === null)
    if (!tree.children(null).some(leads))
      return { ...r, candidates: asApp(r.appRows) }
    const decider = yield* Decider
    const shared = sharedPart(r)
    const walked = yield* walkTreeProgram(
      { tree, record: r.name, whyNot, leads },
      (subject, ids) =>
        decider.decide(subject, decision.anyOf(ids, { max: PICKS_PER_LEVEL }), {
          ...askOptions(r, WALK_INSTRUCTIONS, shared, subject),
          withReason: true,
        }),
    )
    // An answer in no shape to read is a failure, not a finding: nothing
    // is recorded, so the next trigger asks again.
    if (!walked.readable) return yield* new StepFailed({ message: UNREADABLE })
    const picked = rankEnds(walked.ends, whyNot, PLACE_CANDIDATES_MAX).kept.map(
      (e) => e.at.id,
    )
    return {
      ...r,
      candidates: asApp([
        ...picked,
        ...r.appRows.filter((id) => !picked.includes(id)),
      ]),
    }
  }),
)

const STRENGTHS = ['does', 'adjacent', 'no'] as const

const UNREADABLE = 'The model answered in no shape a placement can be read from'

const DECIDE_INSTRUCTIONS = [
  'Decide where the fund files the company below. Each numbered space is a market, sector or theme the fund tracks, shown with its path and the criteria of itself and of the spaces above it. A space’s criteria say what belongs in it, and hold for every space under it.',
  'For each numbered space answer one of: "does" when the company serves that market today, "adjacent" when it could serve that market and does not today, "no" otherwise. Judge only from what the context says.',
].join('\n')

const CRITERIA_CHARS = 400

function decideQuestion(r: Read, candidates: ReadonlyArray<Candidate>): string {
  const lines = [`Where does "${r.name}" belong? Spaces:`]
  candidates.forEach((c, i) => {
    const path = pathOf(r.spaces, c.spaceId)
    lines.push(`${String(i + 1)}. ${path.at(-1)?.label ?? c.spaceId}`)
    const criteria = path.filter((s) => s.criteria !== null)
    if (criteria.length === 0)
      lines.push('   No criteria: judge by its name and its path.')
    for (const s of criteria)
      lines.push(
        `   Criteria (${s.name}): ${oneLine(s.criteria ?? '', CRITERIA_CHARS)}`,
      )
  })
  return lines.join('\n')
}

const decideStep = step.decide(
  'decide',
  { input: Read, output: Decided },
  (r) =>
    Effect.gen(function* () {
      const candidates = r.candidates ?? []
      if (r.skip !== null || candidates.length === 0)
        return { ...r, answers: [], model: null }
      const decider = yield* Decider
      const shared = sharedPart(r)
      const subject = decideQuestion(r, candidates)
      const reading = yield* decider.decide(
        subject,
        decision.each(candidates.length, decision.oneOf(STRENGTHS)),
        askOptions(r, DECIDE_INSTRUCTIONS, shared, subject),
      )
      if (!reading.readable)
        return yield* new StepFailed({ message: UNREADABLE })
      const answers: Array<Answer> = reading.answer.flatMap((a) => {
        const c = candidates.at(a.n - 1)
        return c === undefined
          ? []
          : [
              {
                spaceId: c.spaceId,
                strength: a.pick,
                confidence: a.confidence ?? null,
              },
            ]
      })
      return { ...r, answers, model: reading.model }
    }),
)

// ---------- acting ----------

const wordsOf = (text: string) =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])

/**
 * The passage a placement names when the shortlist named none: the one
 * sharing the most words with the space's path and criteria, the earliest
 * on a tie. With none sharing any, the first passage read.
 */
export function nearestPassage(
  material: ReadonlyArray<Passage>,
  path: ReadonlyArray<Pick<SpaceNode, 'name' | 'criteria'>>,
): string | null {
  const terms = wordsOf(
    path.map((s) => `${s.name} ${s.criteria ?? ''}`).join(' '),
  )
  let best: { ref: string; score: number } | null = null
  for (const p of material) {
    const words = wordsOf(p.text)
    let score = 0
    for (const t of terms) if (words.has(t)) score += 1
    if (best === null || score > best.score) best = { ref: p.ref, score }
  }
  return best?.ref ?? null
}

/** The criteria line a placement was judged against: its own, else the nearest above it. */
const lineOf = (path: ReadonlyArray<SpaceNode>): string | null =>
  [...path].reverse().find((s) => s.lineId !== null)?.lineId ?? null

type Written = {
  emits: Array<DomainEvent>
  placed: Array<{ spaceId: string; name: string }>
  removed: Array<string>
  outcome: PlaceOutput['outcome']
}

const writeFailed = () =>
  new StepFailed({ message: 'Could not write the company’s filings' })

const actStep = step.act('act', { input: Decided, output: PlaceOutput }, (d) =>
  Effect.gen(function* () {
    if (d.skip === 'unchanged' || d.skip === 'sensitive') {
      // Asked nothing, so nothing is written: not even the check.
      const nothing: PlaceOutput = {
        outcome: d.skip,
        placed: [],
        removed: [],
      }
      return nothing
    }
    const { actor } = yield* Writer
    const batchId = actor.via.runId
    const candidates = new Map((d.candidates ?? []).map((c) => [c.spaceId, c]))
    const written = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx): Promise<Written> => {
          const emits: Array<DomainEvent> = []
          const placed: Array<{ spaceId: string; name: string }> = []
          const removed: Array<string> = []
          // A run read before the company's last check (one resumed after
          // a newer run finished) writes nothing over it.
          if (await checkedSince(tx, d.companyId, d.readAt))
            return { emits, placed, removed, outcome: 'superseded' }
          if (d.skip === 'no_material') {
            // Nothing left to read: the app's own filings go with it.
            for (const spaceId of d.appRows)
              if (await unplaceByApp(tx, { entityId: d.companyId, spaceId }))
                removed.push(spaceId)
            await recordPlacementCheck(
              tx,
              d.companyId,
              {
                outcome: 'no_material',
                materialHash: null,
                criteriaHash: null,
              },
              d.readAt,
            )
            return { emits, placed, removed, outcome: 'no_material' }
          }
          for (const a of d.answers) {
            if (a.strength === 'no') {
              if (
                d.appRows.includes(a.spaceId) &&
                (await unplaceByApp(tx, {
                  entityId: d.companyId,
                  spaceId: a.spaceId,
                }))
              )
                removed.push(a.spaceId)
              continue
            }
            const strength: PlacementStrength = a.strength
            const path = pathOf(d.spaces, a.spaceId)
            const c = candidates.get(a.spaceId)
            const lineId = lineOf(path)
            const passage = c?.passage ?? nearestPassage(d.material, path)
            const reason: PlacementReason = {
              ...(lineId === null ? {} : { lineId }),
              ...(passage === null ? {} : { passage }),
              ...(d.model === null ? {} : { model: d.model }),
              batchId,
            }
            const out = await placeByApp(tx, {
              entityId: d.companyId,
              spaceId: a.spaceId,
              strength,
              reason,
              reasonExampleId: c?.exampleId ?? null,
              confidence: a.confidence,
            })
            if (out.emit !== null) emits.push(out.emit)
            if (out.outcome === 'placed' || out.outcome === 'replaced')
              placed.push({
                spaceId: a.spaceId,
                name: path.at(-1)?.name ?? 'A space',
              })
          }
          const outcome = placed.length > 0 ? 'placed' : 'no_match'
          await recordPlacementCheck(
            tx,
            d.companyId,
            {
              outcome,
              materialHash: d.materialHash,
              criteriaHash: d.criteriaHash,
            },
            d.readAt,
          )
          return { emits, placed, removed, outcome }
        }),
      catch: writeFailed,
    })
    // Owed after the commit: each new filing's event drained from the
    // outbox, and each removal's sensitivity lowered.
    if (written.emits.length > 0) yield* drainEventsProgram()
    for (const spaceId of written.removed)
      yield* Effect.promise(() => restampUntagged(d.companyId, spaceId))
    return {
      outcome: written.outcome,
      placed: written.placed,
      removed: written.removed,
    }
  }),
)

/** The filing chain, as the runner lists and resumes it. */
export const PLACE_CHAIN: ChainDef<PlaceInput, PlaceOutput> = {
  name: PLACE_CHAIN_NAME,
  chain: chain(
    step.fetch(
      'read',
      { input: PlaceInput, output: Read },
      readPlacementProgram,
    ),
    walkStep,
    decideStep,
    actStep,
  ),
}
