import { Effect } from 'effect'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  attribute,
  attributeEvent,
  chunk,
  document,
  entity,
  entityAlias,
  entitySpace,
  enrichmentRecord,
  link,
  note,
  signal,
  space,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { interaction, interactionEntity } from '@spaces/db/schema/interactions'
import {
  distribution,
  holding,
  investment,
  mark,
  round,
} from '@spaces/db/schema/portfolio'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import type { AttributeDef } from '../../attributes/registry'
import { fmtMoney } from '../../portfolio/format'
import {
  ContextEntityNotFound,
  ContextLeak,
  ContextQueryFailed,
} from '../../context/errors'
import type { Candidate, RankResult } from '../../context/rank'
import { ref } from '../../context/ref'
import { SIMILAR_TOP_N, SimilarLane } from '../../context/similar-lane'
import { renderAttribute, renderEvent, truncate } from '../../context/render'
import type { ContextEdge } from '../../context/types'
import { documentWidenedSql, noteWidenedSql } from '../read/can-read-sql'
import { recordRelationsProgram } from '../read/relations'
import { sensitivityFor } from '../ai/sensitivity-for'
import { positionAndPeersProgram } from './position'
import { assembleSpaceProgram } from './space-subject'
import {
  alongSpace,
  lineItem,
  liveChainOf,
  mandateItem,
  memosTaggedIn,
  query,
  rankChecked,
  readableDocument,
  readableNote,
  revealed,
  sensitiveChecked,
  standingRead,
  termItem,
} from './spaces'
import type { ContextAudience, NoteGate } from './spaces'

/**
 * The assembler, fetch half: walks the graph from one record, renders every
 * row it finds to a Candidate, and hands the list to the pure ranker.
 * - A space seed is its own subject (`assembleSpaceProgram`); a document seed
 *   puts its own chunks first; a record is placed by its filed spaces' paths
 *   and its leaf spaces' peers.
 * - canRead is enforced in SQL, so a teammate's private note never enters the
 *   ranker. The output re-checks as an invariant; a hit is a bug.
 * - Deterministic on (data, asOf, user): no Date.now(), and every fetch is
 *   ordered so the ranker's first-wins dedupe sees a stable input.
 * - Judgment memory (embedding pin, pgvector) is the `SimilarLane` service:
 *   declared here, provided by the caller.
 */

export { ContextEntityNotFound, ContextLeak, ContextQueryFailed }
export type { ContextAudience }

export type AssembleScope = { entityId: string }

export type AssembleOptions = {
  user: { id: string }
  /**
   * Who will read the result, and so whose memory it may read: `asker` for
   * the asker alone, `shared` for anything others read. No default, so a
   * new caller has to choose.
   */
  audience: ContextAudience
  /** ISO 8601 — the only clock. */
  asOf: string
  budgetChars: number
  /** Task text; enables the lexical lane and glossary matching. */
  taskText?: string | undefined
  /**
   * The judgment-memory mode: add the `similar` lane — the nearest
   * close_reasons and terminal-stage notes of *other* companies (the
   * `SimilarLane` service). Off unless asked for, and for any subject but a
   * deal or a company, so a default assembly runs no extra statements and
   * returns no extra items.
   */
  similar?: boolean | undefined
  /**
   * Leave out every chunk stamped `chunk.sensitive` — set by an AI caller
   * whose lane routes to a non-local provider, so a normal subject never
   * carries a neighbour's sensitive chunks into a cloud prompt. Filtered in
   * SQL and re-checked on the output (`sensitiveChecked`). Off, the
   * assembly is unchanged.
   */
  excludeSensitive?: boolean | undefined
  /**
   * A space id to ask from: the criteria, guidance and terms come from that
   * space's path alone, whether or not the record is filed there. The
   * record's own material is unchanged. A space subject is its own path and
   * ignores it.
   */
  space?: string | undefined
}

export type AssembleResult = RankResult & {
  /** The record actually assembled (after any merge redirect). */
  seed: { id: string; kind: string; name: string }
  /**
   * Something assembled is sensitive: the seed by any input, or, for a
   * space seed, a subspace or member below it.
   */
  sensitive: boolean
  /** Every entity the context is about, for the caller's egress gate. */
  reveals: ReadonlyArray<string>
}

const NOTE_MAX = 2000
const EVENTS_MAX = 25
const INTERACTIONS_MAX = 25
const TASKS_MAX = 25
const CHUNKS_PER_DOC = 12
/** A document seed's chunks read; the budget decides how many land. */
const SEED_CHUNKS_MAX = 60

const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : typeof d === 'string' ? d : d.toISOString()

const edgeOf = (relation: string): ContextEdge =>
  relation === 'references' ||
  relation === 'tagged_in' ||
  relation === 'mentions' ||
  relation === 'derived_from' ||
  relation === 'supersedes'
    ? relation
    : 'mentions'

/** The live chain of the space a question is asked from, and its path. */
export const assembleProgram = Effect.fn('assembleProgram')(function* (
  scope: AssembleScope,
  opts: AssembleOptions,
): Effect.fn.Return<
  AssembleResult,
  ContextQueryFailed | ContextEntityNotFound | ContextLeak,
  SimilarLane
> {
  const userId = opts.user.id
  const readable = readableNote(userId)
  const excludeSensitive = opts.excludeSensitive === true
  const noSensitive = excludeSensitive ? eq(chunk.sensitive, false) : undefined

  // ---------- seed (follow a merge redirect, one hop) ----------
  let seed = (yield* query(() =>
    db
      .select({
        id: entity.id,
        kind: entity.kind,
        objectId: entity.objectId,
        name: entity.canonicalName,
        values: entity.values,
        mergedIntoId: entity.mergedIntoId,
      })
      .from(entity)
      .where(eq(entity.id, scope.entityId)),
  )).at(0)
  if (seed?.mergedIntoId) {
    seed = (yield* query(() =>
      db
        .select({
          id: entity.id,
          kind: entity.kind,
          objectId: entity.objectId,
          name: entity.canonicalName,
          values: entity.values,
          mergedIntoId: entity.mergedIntoId,
        })
        .from(entity)
        .where(eq(entity.id, seed!.mergedIntoId!)),
    )).at(0)
  }
  if (!seed)
    return yield* new ContextEntityNotFound({
      id: scope.entityId,
      message: 'Record not found',
    })
  const seedId = seed.id
  // A space is a subject of its own: its tree, members, memos and terms.
  if (seed.kind === 'space') return yield* assembleSpaceProgram(seedId, opts)

  const candidates: Array<Candidate> = []
  // note visibility rows we let through, for the output invariant
  const noteRows = new Map<string, NoteGate>()

  // ---------- hop 0: attributes ----------
  const values = seed.values
  const objectId = seed.objectId
  const defs: Array<AttributeDef> = objectId
    ? (yield* query(() =>
        db
          .select()
          .from(attribute)
          .where(
            and(
              eq(attribute.objectId, objectId),
              eq(attribute.archived, false),
            ),
          )
          .orderBy(asc(attribute.sortOrder), asc(attribute.slug)),
      )).map((r) => ({
        id: r.id,
        objectId: r.objectId,
        slug: r.slug,
        name: r.name,
        type: r.type,
        options: r.options,
        isSystem: r.isSystem,
        archived: r.archived,
        sortOrder: r.sortOrder,
      }))
    : []

  // names for record + actor references, one fetch each
  const refIds = new Set<string>()
  const actorIds = new Set<string>()
  for (const d of defs) {
    const v = values[d.slug]
    if (v == null) continue
    const ids = (Array.isArray(v) ? v : [v]).map(String)
    if (d.type === 'record_reference') ids.forEach((i) => refIds.add(i))
    if (d.type === 'actor_reference') ids.forEach((i) => actorIds.add(i))
  }
  const names = new Map<string, string>()
  if (refIds.size > 0)
    for (const r of yield* query(() =>
      db
        .select({ id: entity.id, name: entity.canonicalName })
        .from(entity)
        .where(inArray(entity.id, [...refIds])),
    ))
      names.set(r.id, r.name)
  const userNames = new Map<string, string>()
  for (const u of yield* query(() =>
    db.select({ id: user.id, name: user.name }).from(user),
  ))
    userNames.set(u.id, u.name)
  actorIds.forEach((id) => {
    const n = userNames.get(id)
    if (n) names.set(id, n)
  })
  const lookup = (id: string) => names.get(id)

  const attrText: Array<string> = []
  for (const d of defs) {
    const text = renderAttribute(d, values[d.slug], lookup)
    if (text == null) continue
    attrText.push(text)
    candidates.push({
      ref: ref.attr(seedId, d.slug),
      kind: 'attribute',
      text,
      entityIds: [seedId],
      at: null,
      hop: 0,
    })
  }

  // identity aliases are facts about the record too
  for (const a of yield* query(() =>
    db
      .select({ kind: entityAlias.kind, value: entityAlias.valueNorm })
      .from(entityAlias)
      .where(
        and(eq(entityAlias.entityId, seedId), eq(entityAlias.isIdentity, true)),
      )
      .orderBy(asc(entityAlias.kind), asc(entityAlias.valueNorm)),
  )) {
    const text = `${a.kind}: ${a.value}`
    attrText.push(text)
    candidates.push({
      ref: ref.attr(seedId, `alias.${a.kind}`),
      kind: 'attribute',
      text,
      entityIds: [seedId],
      at: null,
      hop: 0,
    })
  }

  // ---------- hop 0: a document seed's own chunks, first ----------
  if (seed.kind === 'document') {
    const doc = (yield* query(() =>
      db
        .select({
          filename: document.filename,
          kind: document.kind,
          visibility: document.visibility,
          authorId: document.authorId,
          widened: documentWidenedSql(userId),
        })
        .from(document)
        .where(eq(document.entityId, seedId)),
    )).at(0)
    // The seed's gate is the caller's (`recordContextProgram`); kept here so
    // the output invariant refuses a private seed that slipped past it.
    if (doc)
      noteRows.set(seedId, {
        visibility: doc.visibility,
        authorId: doc.authorId,
        widened: doc.widened,
      })
    const label = doc?.filename ?? seed.name
    const own = yield* query(() =>
      db
        .select({
          idx: chunk.idx,
          text: chunk.text,
          lex: opts.taskText
            ? sql<number>`ts_rank(to_tsvector('english', ${chunk.text}), plainto_tsquery('english', ${opts.taskText}))`
            : sql<number>`0`,
        })
        .from(chunk)
        .where(
          and(
            eq(chunk.entityId, seedId),
            eq(chunk.sourceKind, 'document'),
            noSensitive,
          ),
        )
        .orderBy(asc(chunk.idx))
        .limit(SEED_CHUNKS_MAX),
    )
    const hits = own
      .filter((c) => Number(c.lex) > 1e-9)
      .sort((a, b) => Number(b.lex) - Number(a.lex) || a.idx - b.idx)
    const lexical = new Map(hits.map((c, i) => [c.idx, i + 1]))
    for (const c of own)
      candidates.push({
        ref: ref.doc(seedId, c.idx),
        kind: 'doc_chunk',
        text: `${label}${doc ? ` [${doc.kind}]` : ''} p.${c.idx + 1}: ${c.text}`,
        entityIds: [seedId],
        at: null,
        hop: 0,
        lexicalRank: lexical.get(c.idx),
      })
  }

  // ---------- hop 0: history ----------
  const defName = (slug: string) =>
    defs.find((d) => d.slug === slug)?.name ?? slug
  for (const ev of yield* query(() =>
    db
      .select()
      .from(attributeEvent)
      .where(eq(attributeEvent.entityId, seedId))
      .orderBy(desc(attributeEvent.at), asc(attributeEvent.id))
      .limit(EVENTS_MAX),
  )) {
    const actor =
      ev.actorType === 'user'
        ? (userNames.get(ev.actorId ?? '') ?? 'someone')
        : ev.actorType
    const at = ev.at.toISOString()
    candidates.push({
      ref: ref.event(ev.id),
      kind: 'event',
      text: renderEvent(defName(ev.attrSlug), ev.from, ev.to, actor, at),
      entityIds: [seedId],
      at,
      hop: 0,
    })
  }
  for (const s of yield* query(() =>
    db
      .select()
      .from(signal)
      .where(eq(signal.entityId, seedId))
      .orderBy(desc(signal.observedAt), asc(signal.id))
      .limit(EVENTS_MAX),
  )) {
    candidates.push({
      ref: ref.event(s.id),
      kind: 'event',
      text: `Signal (${s.source}): ${truncate(JSON.stringify(s.payload), 300)}`,
      entityIds: [seedId],
      at: s.observedAt.toISOString(),
      hop: 0,
    })
  }
  for (const e of yield* query(() =>
    db
      .select({
        id: enrichmentRecord.id,
        provider: enrichmentRecord.provider,
        at: enrichmentRecord.fetchedAt,
      })
      .from(enrichmentRecord)
      .where(eq(enrichmentRecord.entityId, seedId))
      .orderBy(desc(enrichmentRecord.fetchedAt), asc(enrichmentRecord.id))
      .limit(EVENTS_MAX),
  )) {
    candidates.push({
      ref: ref.event(e.id),
      kind: 'event',
      text: `Enriched via ${e.provider} on ${e.at.toISOString().slice(0, 10)}`,
      entityIds: [seedId],
      at: e.at.toISOString(),
      hop: 0,
    })
  }

  // ---------- hop 0: portfolio ledger ----------
  for (const r of yield* query(() =>
    db
      .select()
      .from(round)
      .where(eq(round.companyId, seedId))
      .orderBy(asc(round.date), asc(round.id)),
  )) {
    const raised =
      r.raised != null ? fmtMoney(Number(r.raised), r.currency ?? 'USD') : null
    candidates.push({
      ref: ref.event(r.id),
      kind: 'event',
      text: `Round ${r.kind} on ${r.date}${raised ? `: raised ${raised}` : ''}`,
      entityIds: [seedId],
      at: r.date,
      hop: 0,
    })
  }
  const h = (yield* query(() =>
    db
      .select({ id: holding.id })
      .from(holding)
      .where(eq(holding.companyId, seedId)),
  )).at(0)
  if (h) {
    for (const i of yield* query(() =>
      db
        .select()
        .from(investment)
        .where(eq(investment.holdingId, h.id))
        .orderBy(asc(investment.date), asc(investment.id)),
    ))
      candidates.push({
        ref: ref.event(i.id),
        kind: 'event',
        text: `Invested ${fmtMoney(Number(i.amount), i.currency)} (${i.instrument}) on ${i.date}`,
        entityIds: [seedId],
        at: i.date,
        hop: 0,
      })
    for (const m of yield* query(() =>
      db
        .select()
        .from(mark)
        .where(eq(mark.holdingId, h.id))
        .orderBy(asc(mark.date), asc(mark.id)),
    ))
      candidates.push({
        ref: ref.event(m.id),
        kind: 'event',
        text: `Marked at ${fmtMoney(Number(m.fairValue), m.currency)} (${m.basis}) on ${m.date}`,
        entityIds: [seedId],
        at: m.date,
        hop: 0,
      })
    for (const d of yield* query(() =>
      db
        .select()
        .from(distribution)
        .where(eq(distribution.holdingId, h.id))
        .orderBy(asc(distribution.date), asc(distribution.id)),
    ))
      candidates.push({
        ref: ref.event(d.id),
        kind: 'event',
        text: `Distribution ${d.kind}: ${fmtMoney(Number(d.amount), d.currency)} on ${d.date}`,
        entityIds: [seedId],
        at: d.date,
        hop: 0,
      })
  }

  // ---------- hop 1: links, both directions ----------
  const links = yield* query(() =>
    db
      .select()
      .from(link)
      .where(or(eq(link.fromEntityId, seedId), eq(link.toEntityId, seedId)))
      .orderBy(asc(link.relation), asc(link.id)),
  )
  const otherIds = [
    ...new Set(
      links.map((l) =>
        l.fromEntityId === seedId ? l.toEntityId : l.fromEntityId,
      ),
    ),
  ]
  // An archived record leaves the walk: its links stay, it is not read.
  const others = new Map<string, { kind: string; name: string }>()
  if (otherIds.length > 0)
    for (const o of yield* query(() =>
      db
        .select({
          id: entity.id,
          kind: entity.kind,
          name: entity.canonicalName,
        })
        .from(entity)
        .where(and(inArray(entity.id, otherIds), isNull(entity.archivedAt))),
    ))
      others.set(o.id, { kind: o.kind, name: o.name })

  // A deal is one opportunity in one company: the company is what is filed
  // in spaces and what mail and meetings stand on, with the deal's people.
  // So a deal reads its spaces and its conversations through them, as its
  // record's Interactions tab does.
  const through = (slug: string): Array<string> =>
    seed.kind !== 'deal'
      ? []
      : links
          .filter(
            (l) =>
              l.fromEntityId === seedId &&
              l.relation === 'references' &&
              l.attrSlug === slug &&
              others.has(l.toEntityId),
          )
          .map((l) => l.toEntityId)
  const filedAs = [seedId, ...through('company')]
  const spokenWith = [...filedAs, ...through('people')]

  const noteIds = otherIds.filter((id) => others.get(id)?.kind === 'note')
  const docIds = otherIds.filter((id) => others.get(id)?.kind === 'document')

  // notes + memos — canRead in SQL
  const notesById = new Map<string, typeof note.$inferSelect>()
  // rows let through only because an email was widened to the reader
  const widenedIds = new Set<string>()
  if (noteIds.length > 0)
    for (const { n, widened } of yield* query(() =>
      db
        .select({ n: note, widened: noteWidenedSql(userId) })
        .from(note)
        .where(and(inArray(note.entityId, noteIds), readable)),
    )) {
      notesById.set(n.entityId, n)
      if (widened) widenedIds.add(n.entityId)
    }

  // documents + chunks — canRead in SQL, so a private attachment's chunks
  // are never read for anyone but its author
  const docsById = new Map<
    string,
    {
      filename: string | null
      kind: string
      createdAt: Date
      visibility: string
      authorId: string | null
      widened: boolean
    }
  >()
  if (docIds.length > 0)
    for (const d of yield* query(() =>
      db
        .select({
          id: document.entityId,
          filename: document.filename,
          kind: document.kind,
          createdAt: document.createdAt,
          visibility: document.visibility,
          authorId: document.authorId,
          widened: documentWidenedSql(userId),
        })
        .from(document)
        .where(
          and(inArray(document.entityId, docIds), readableDocument(userId)),
        ),
    ))
      docsById.set(d.id, d)
  const readableDocIds = docIds.filter((id) => docsById.has(id))
  const chunks = readableDocIds.length
    ? yield* query(() =>
        db
          .select({
            docId: chunk.entityId,
            idx: chunk.idx,
            text: chunk.text,
            lex: opts.taskText
              ? sql<number>`ts_rank(to_tsvector('english', ${chunk.text}), plainto_tsquery('english', ${opts.taskText}))`
              : sql<number>`0`,
          })
          .from(chunk)
          // A document's chunks only: note and attribute chunks
          // are the semantic lane's, and render as their own kinds.
          .where(
            and(
              inArray(chunk.entityId, readableDocIds),
              eq(chunk.sourceKind, 'document'),
              noSensitive,
            ),
          )
          .orderBy(asc(chunk.entityId), asc(chunk.idx)),
      )
    : []
  // lexical lane: rank chunks with a positive score; ties by doc, idx
  const lexRank = new Map<string, number>()
  if (opts.taskText) {
    const hits = chunks
      // ts_rank reports 1e-20, not 0, for a miss
      .filter((c) => Number(c.lex) > 1e-9)
      .sort(
        (a, b) =>
          Number(b.lex) - Number(a.lex) ||
          a.docId.localeCompare(b.docId) ||
          a.idx - b.idx,
      )
    hits.forEach((c, i) => lexRank.set(ref.doc(c.docId, c.idx), i + 1))
  }

  // An inbound reference that is a relationship's owner side reads under the
  // seed's inverse attribute: `Team: Ada (person)`.
  const inverseName = new Map<string, string>()
  if (links.some((l) => l.relation === 'references' && l.toEntityId === seedId))
    for (const half of yield* recordRelationsProgram(seedId).pipe(
      Effect.mapError((e) => new ContextQueryFailed({ cause: e.cause })),
    ))
      if (half.derived)
        for (const item of half.items)
          inverseName.set(`${item.id}:${half.linkSlug}`, half.name)

  const seenDocs = new Set<string>()
  for (const l of links) {
    const otherId = l.fromEntityId === seedId ? l.toEntityId : l.fromEntityId
    const other = others.get(otherId)
    if (!other) continue
    const edge = edgeOf(l.relation)
    switch (other.kind) {
      case 'note': {
        const n = notesById.get(otherId)
        if (!n) continue // private-and-not-mine, or gone
        noteRows.set(otherId, {
          visibility: n.visibility,
          authorId: n.authorId,
          widened: widenedIds.has(otherId),
        })
        const isMemo = n.kind === 'memo'
        const body = truncate(n.bodyMd, NOTE_MAX)
        candidates.push({
          ref: isMemo ? ref.memo(otherId) : ref.note(otherId),
          kind: isMemo ? 'memo' : 'note',
          text: `${isMemo ? 'Memo' : 'Note'}: ${n.title}${body ? `\n${body}` : ''}`,
          entityIds: [seedId, otherId],
          at: n.updatedAt.toISOString(),
          hop: 1,
          edge,
        })
        break
      }
      case 'document': {
        if (seenDocs.has(otherId)) break
        seenDocs.add(otherId)
        const d = docsById.get(otherId)
        if (!d) break // private-and-not-mine, or gone
        noteRows.set(otherId, {
          visibility: d.visibility,
          authorId: d.authorId,
          widened: d.widened,
        })
        const label = d.filename ?? other.name
        const mine = chunks.filter((c) => c.docId === otherId)
        const pick = opts.taskText
          ? mine
              .filter((c) => lexRank.has(ref.doc(c.docId, c.idx)))
              .concat(mine.filter((c) => !lexRank.has(ref.doc(c.docId, c.idx))))
              .slice(0, CHUNKS_PER_DOC)
          : mine.slice(0, CHUNKS_PER_DOC)
        for (const c of pick) {
          const r = ref.doc(otherId, c.idx)
          candidates.push({
            ref: r,
            kind: 'doc_chunk',
            text: `${label} [${d.kind}] p.${c.idx + 1}: ${c.text}`,
            entityIds: [seedId, otherId],
            at: d.createdAt.toISOString(),
            hop: 1,
            edge,
            lexicalRank: lexRank.get(r),
          })
        }
        break
      }
      case 'space':
      case 'term':
        break // spaces via entity_space below; terms via task text
      default: {
        // a linked record: the reference line, or the mention name
        if (l.relation === 'references' && l.fromEntityId === seedId) break // already an attribute
        const inverse = inverseName.get(`${otherId}:${l.attrSlug}`)
        const label =
          l.relation !== 'references'
            ? `${other.kind}: ${other.name}`
            : inverse !== undefined
              ? `${inverse}: ${other.name} (${other.kind})`
              : `Referenced by ${other.kind}: ${other.name} (${l.attrSlug})`
        candidates.push({
          ref: ref.attr(
            otherId,
            l.relation === 'references' ? l.attrSlug : l.relation,
          ),
          kind: 'attribute',
          text: label,
          entityIds: [seedId, otherId],
          at: null,
          hop: 1,
          edge,
        })
      }
    }
  }

  // ---------- hop 1/2: spaces → memos up the tree ----------
  // An archived space leaves the climb; the filing that reached it stays.
  const tags = yield* query(() =>
    db
      .selectDistinct({ spaceId: entitySpace.spaceId, path: space.path })
      .from(entitySpace)
      .innerJoin(space, eq(space.entityId, entitySpace.spaceId))
      .where(inArray(entitySpace.entityId, filedAs))
      .orderBy(asc(space.path)),
  )
  // Where it sits, and the companies beside it in its leaf spaces.
  candidates.push(
    ...(yield* positionAndPeersProgram({ id: seedId, objectId, values }, tags)),
  )
  const chain =
    tags.length > 0 ? yield* liveChainOf(tags.map((t) => t.path)) : []
  if (tags.length > 0) {
    const direct = new Set(tags.map((t) => t.spaceId))
    const memos = yield* memosTaggedIn(
      chain.map((s) => s.id),
      userId,
    )
    for (const m of memos) {
      noteRows.set(m.n.entityId, {
        visibility: m.n.visibility,
        authorId: m.n.authorId,
      })
      candidates.push({
        ref: ref.memo(m.n.entityId),
        kind: 'memo',
        text: `Memo: ${m.n.title}\n${truncate(m.n.bodyMd, NOTE_MAX)}`,
        entityIds: [m.spaceId, m.n.entityId],
        at: m.n.updatedAt.toISOString(),
        hop: direct.has(m.spaceId) ? 1 : 2,
        edge: 'space',
      })
    }
  }

  // ---------- hop 1: interactions + tasks ----------
  for (const i of yield* query(() =>
    db
      .select({ i: interaction })
      .from(interaction)
      .where(
        inArray(
          interaction.id,
          db
            .select({ id: interactionEntity.interactionId })
            .from(interactionEntity)
            .where(inArray(interactionEntity.entityId, spokenWith)),
        ),
      )
      .orderBy(desc(interaction.occurredAt), asc(interaction.id))
      .limit(INTERACTIONS_MAX),
  )) {
    const at = i.i.occurredAt.toISOString()
    candidates.push({
      ref: ref.interaction(i.i.id),
      kind: 'interaction',
      text: `${i.i.kind} on ${at.slice(0, 10)}${i.i.subject ? `: ${i.i.subject}` : ''}`,
      entityIds: [seedId],
      at,
      hop: 1,
      edge: 'mentions',
    })
  }
  for (const t of yield* query(() =>
    db
      .select({ t: task })
      .from(taskEntity)
      .innerJoin(task, eq(task.id, taskEntity.taskId))
      .where(eq(taskEntity.entityId, seedId))
      .orderBy(asc(task.dueDate), asc(task.id))
      .limit(TASKS_MAX),
  )) {
    const status = t.t.doneAt ? 'done' : 'open'
    candidates.push({
      ref: ref.task(t.t.id),
      kind: 'task',
      text: `Task (${status}${t.t.dueDate ? `, due ${t.t.dueDate}` : ''}): ${t.t.content}`,
      entityIds: [seedId],
      at: iso(t.t.doneAt) ?? t.t.createdAt.toISOString(),
      hop: 1,
      edge: 'mentions',
    })
  }

  // ---------- standing: mandate, the path's lines, glossary ----------
  // The paths standing text is read along: the record's filings, or the one
  // space the question is asked from. Criteria and memory flow down the
  // tree: every live space on every path speaks, nearest first.
  const standing = yield* standingRead(
    opts.space === undefined
      ? { chain, filed: tags.map((t) => t.path) }
      : yield* alongSpace(opts.space),
    {
      readerId: userId,
      audience: opts.audience,
      terms: {
        haystack: `${opts.taskText ?? ''}\n${attrText.join('\n')}`,
        scopedAlways: false,
      },
    },
  )
  if (standing.mandate !== null)
    candidates.push(mandateItem(standing.mandate, noteRows))
  candidates.push(
    ...standing.criteria.map((l) => lineItem('criteria', l)),
    ...standing.memory.map((l) => lineItem('guidance', l)),
    ...standing.terms.map(termItem),
  )

  // ---------- sideways: judgment memory (mode `similar` only) ----------
  // Only a deal or a company has judgments to compare; any other subject
  // runs no lane statement at all.
  if (
    opts.similar === true &&
    (seed.kind === 'company' || seed.kind === 'deal')
  ) {
    // A company's deals are where its judgments live, so they anchor with
    // it — and, being this record's own history, never rank as "similar".
    // A deal anchors with its company, so the lane only ever answers with
    // another company's judgment.
    const anchorIds =
      seed.kind === 'company'
        ? [seedId, ...otherIds.filter((id) => others.get(id)?.kind === 'deal')]
        : [
            seedId,
            ...links
              .filter(
                (l) =>
                  l.fromEntityId === seedId &&
                  l.relation === 'references' &&
                  l.attrSlug === 'company' &&
                  others.get(l.toEntityId)?.kind === 'company',
              )
              .map((l) => l.toEntityId),
          ]
    const present = new Set(candidates.map((c) => c.ref))
    const lane = yield* SimilarLane
    let taken = 0
    for (const { noteRow, ...c } of yield* lane.candidates({
      userId,
      anchorIds,
      ...(excludeSensitive ? { excludeSensitive } : {}),
    })) {
      if (taken >= SIMILAR_TOP_N) break
      // Dedupe by ref against the lanes above: a note the walk already
      // reached is context about this record, not a sideways precedent.
      if (present.has(c.ref)) continue
      present.add(c.ref)
      if (noteRow)
        noteRows.set(noteRow.entityId, {
          visibility: noteRow.visibility,
          authorId: noteRow.authorId,
          widened: noteRow.widened,
        })
      candidates.push(c)
      taken += 1
    }
  }

  // ---------- supersedes: a replaced note or document ranks lower ----------
  const versioned = new Set<string>()
  for (const c of candidates)
    if (c.kind === 'note' || c.kind === 'memo' || c.kind === 'doc_chunk')
      for (const id of c.entityIds) if (id !== seedId) versioned.add(id)
  if (versioned.size > 0) {
    const replaced = new Set(
      (yield* query(() =>
        db
          .selectDistinct({ id: link.toEntityId })
          .from(link)
          .where(
            and(
              eq(link.relation, 'supersedes'),
              inArray(link.toEntityId, [...versioned]),
            ),
          ),
      )).map((r) => r.id),
    )
    for (const c of candidates)
      if (c.entityIds.some((id) => id !== seedId && replaced.has(id)))
        c.superseded = true
  }

  // ---------- rank, held to canRead ----------
  const result = yield* rankChecked(candidates, noteRows, opts)
  if (excludeSensitive) yield* sensitiveChecked(result.items)
  const sensitivity = yield* sensitivityFor(seedId).pipe(
    Effect.catchTags({
      SensitivityReadFailed: (e) =>
        Effect.fail(new ContextQueryFailed({ cause: e.cause })),
      SensitivityEntityNotFound: () =>
        Effect.fail(
          new ContextEntityNotFound({
            id: seedId,
            message: 'Record not found',
          }),
        ),
    }),
  )
  return {
    ...result,
    seed: { id: seedId, kind: seed.kind, name: seed.name },
    sensitive: sensitivity.sensitivity === 'sensitive',
    reveals: revealed(seedId, result.items),
  }
})
