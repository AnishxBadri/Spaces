import { Effect } from 'effect'
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  chunk,
  document,
  entity,
  link,
  mandate,
  note,
  space,
  term,
} from '@spaces/db/schema'
import { lineLabel } from '../../context/cite'
import {
  ContextEntityNotFound,
  ContextLeak,
  ContextQueryFailed,
} from '../../context/errors'
import { rank } from '../../context/rank'
import type { Candidate, RankResult } from '../../context/rank'
import { parseRef, ref } from '../../context/ref'
import { truncate } from '../../context/render'
import { fmtMoney } from '../../portfolio/format'
import { canRead } from '../../read-policy'
import { documentWidenedSql, noteWidenedSql } from '../read/can-read-sql'
import {
  lineOwners,
  liveCriteriaOn,
  liveDefinition,
  liveGuidanceFor,
} from '../standing/read'

/**
 * The builders the assembler, its space subject and the watch brief share:
 * the live ancestor chain of some spaces, the memos tagged into them, the
 * mandate, the standing lines and terms along a path, and the ranked,
 * `canRead`-checked output.
 * - `canRead` is applied in SQL: a note or a document is readable when
 *   shared, the reader's own, or an email widened to them. An
 *   integration authors neither, so it reads shared only.
 * - Every fetch is ordered, so a caller's first-wins dedupe is stable.
 */

export const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ContextQueryFailed({ cause }),
  })

/** `canRead` as a SQL predicate over `note`, for one reader. */
export const readableNote = (readerId: string) =>
  or(
    eq(note.visibility, 'shared'),
    eq(note.authorId, readerId),
    noteWidenedSql(readerId),
  )

/** `canRead` as a SQL predicate over `document`, for one reader. */
export const readableDocument = (readerId: string) =>
  or(
    eq(document.visibility, 'shared'),
    eq(document.authorId, readerId),
    documentWidenedSql(readerId),
  )

/**
 * Every live space at or above any of `paths`, root first. An archived
 * space leaves the chain; the filings that reached it stay.
 */
export const liveChainOf = (paths: ReadonlyArray<string>) =>
  query(() =>
    db
      .select({ id: space.entityId, path: space.path })
      .from(space)
      .where(
        and(
          or(...paths.map((p) => sql`${space.path} @> ${p}`)),
          isNull(space.archivedAt),
        ),
      )
      .orderBy(asc(space.path)),
  )

/**
 * The name of every space at or above any of `paths`, archived ones
 * included, keyed by path: what `pathLabel` reads.
 */
export const spaceNamesAbove = (paths: ReadonlyArray<string>) =>
  query(async () =>
    paths.length === 0
      ? []
      : db
          .select({ path: space.path, name: entity.canonicalName })
          .from(space)
          .innerJoin(entity, eq(entity.id, space.entityId))
          .where(or(...paths.map((p) => sql`${space.path} @> ${p}`)))
          .orderBy(asc(space.path)),
  ).pipe(Effect.map((rows) => new Map(rows.map((r) => [r.path, r.name]))))

/** A space's full path in words, root first: `Energy › Storage`. */
export const pathLabel = (
  path: string,
  names: ReadonlyMap<string, string>,
): string => {
  const labels = path.split('.')
  return labels
    .flatMap((_, i) => {
      const name = names.get(labels.slice(0, i + 1).join('.'))
      return name === undefined ? [] : [name]
    })
    .join(' › ')
}

/**
 * Spaces nearest first: by how many levels each sits above the nearest of
 * `filed` (0 is a filed space itself), then by path. A space above two
 * filings takes the nearer distance, once.
 */
export const nearestFirst = <TSpace extends { path: string }>(
  spaces: ReadonlyArray<TSpace>,
  filed: ReadonlyArray<string>,
): Array<TSpace> => {
  const depth = (p: string) => p.split('.').length
  const distance = (s: TSpace) =>
    Math.min(
      ...filed
        .filter((f) => f === s.path || f.startsWith(`${s.path}.`))
        .map((f) => depth(f) - depth(s.path)),
    )
  return spaces
    .map((s) => ({ s, d: distance(s) }))
    .filter((x) => Number.isFinite(x.d))
    .sort((a, b) => (a.d !== b.d ? a.d - b.d : a.s.path < b.s.path ? -1 : 1))
    .map((x) => x.s)
}

/** What a criteria or memory line enters as, before the ranker's share. */
export const LINE_MAX = 280

/**
 * Who a context is built for, which decides whose memory it may read:
 * - `asker`: the asker alone (Ask, and an assistant on their token). Their
 *   own memory, then each space's, then the fund's.
 * - `shared`: a result others will read (a proposal, a column value, a
 *   summary, a brief). Each space's memory and the fund's, never a person's.
 */
export type ContextAudience = 'asker' | 'shared'

/**
 * Where a standing row comes from: a space (by its own name, and its full
 * path in words for a citation), the reader alone, the fund, or the whole
 * workspace for a term scoped to no space.
 */
export type StandingSource =
  | { kind: 'space'; spaceId: string; name: string; label: string }
  | { kind: 'me' }
  | { kind: 'fund' }
  | { kind: 'workspace' }

/** A criteria or memory line, whole, with where it comes from. */
export type StandingLine = {
  id: string
  text: string
  createdAt: Date
  source: StandingSource
}

/** A term that could enter, its live definition whole. */
export type StandingTerm = {
  id: string
  name: string
  definition: string
  source: Extract<StandingSource, { kind: 'space' | 'workspace' }>
}

/**
 * The active mandate as it enters a context: its head line (empty when it
 * sets nothing) and the start of its memo, with the note it lives in.
 */
export type StandingMandate = {
  id: string
  head: string
  text: string
  updatedAt: Date
  note: NoteGate & { entityId: string }
}

/** Everything standing a context reads along some paths, in reading order. */
export type StandingRead = {
  mandate: StandingMandate | null
  criteria: ReadonlyArray<StandingLine>
  memory: ReadonlyArray<StandingLine>
  terms: ReadonlyArray<StandingTerm>
}

/**
 * Which terms enter: those whose name or an alias the `haystack` holds (a
 * scoped one always with `scopedAlways`), or `all` that could.
 */
export type TermFilter = { haystack: string; scopedAlways: boolean } | 'all'

type Spaces = ReadonlyArray<{ id: string; path: string }>

/** Each space as a source, keyed by its id. */
const spaceSourcesOf = Effect.fn('spaceSourcesOf')(function* (spaces: Spaces) {
  const names = yield* spaceNamesAbove(spaces.map((s) => s.path))
  return new Map(
    spaces.map((s) => [
      s.id,
      {
        kind: 'space' as const,
        spaceId: s.id,
        name: names.get(s.path) ?? '',
        label: pathLabel(s.path, names),
      },
    ]),
  )
})

/** Each space's live criteria, in the order given. */
const criteriaOf = Effect.fn('criteriaOf')(function* (
  spaces: Spaces,
  sources: ReadonlyMap<string, StandingSource>,
) {
  if (spaces.length === 0) return []
  const criteria = yield* query(() =>
    liveCriteriaOn(
      db,
      spaces.map((s) => s.id),
    ),
  )
  return spaces.flatMap((s): Array<StandingLine> => {
    const c = criteria.find((r) => r.spaceId === s.id)
    const source = sources.get(s.id)
    return c === undefined || source === undefined ? [] : [{ ...c, source }]
  })
})

/**
 * The memory a context reads along some spaces: for the `asker`, their own
 * lines first; then each space's in the order given; then the fund's.
 * Another member's line is never read, and a `shared` context reads no
 * person's.
 */
const memoryOf = Effect.fn('memoryOf')(function* (
  spaces: Spaces,
  sources: ReadonlyMap<string, StandingSource>,
  opts: { readerId: string; audience: ContextAudience },
) {
  const ownerId = opts.audience === 'asker' ? opts.readerId : null
  const memory = yield* query(() =>
    liveGuidanceFor(
      db,
      ownerId,
      spaces.map((s) => s.id),
    ),
  )
  const line = (
    g: (typeof memory)[number],
    source: StandingSource,
  ): StandingLine => ({
    id: g.id,
    text: g.text,
    createdAt: g.createdAt,
    source,
  })
  const out: Array<StandingLine> = []
  if (ownerId !== null)
    for (const g of memory)
      if (g.userId === ownerId) out.push(line(g, { kind: 'me' }))
  for (const s of spaces) {
    const source = sources.get(s.id)
    if (source === undefined) continue
    for (const g of memory)
      if (g.userId === null && g.spaceId === s.id) out.push(line(g, source))
  }
  for (const g of memory)
    if (g.userId === null && g.spaceId === null)
      out.push(line(g, { kind: 'fund' }))
  return out
})

/**
 * The glossary a context reads along some paths:
 * - a workspace-wide term enters when `filter` lets it;
 * - a term scoped to a space in `chain` enters the same way; a term scoped
 *   anywhere else never does;
 * - two entering scoped terms that share a name (ignoring case) on one of
 *   `filed`'s paths: the nearer space's enters, its ancestor's does not. On
 *   two different paths both enter.
 * By name, then id.
 */
const termsOf = Effect.fn('termsOf')(function* (
  chain: Spaces,
  filed: ReadonlyArray<string>,
  filter: TermFilter,
) {
  const chainIds = chain.map((s) => s.id)
  const rows = yield* query(() =>
    db
      .select({
        entityId: term.entityId,
        name: term.name,
        aliases: term.aliases,
        spaceId: term.spaceId,
        spaceName: entity.canonicalName,
        spacePath: space.path,
        definitionMd: liveDefinition(term.entityId),
      })
      .from(term)
      .leftJoin(space, eq(space.entityId, term.spaceId))
      .leftJoin(entity, eq(entity.id, term.spaceId))
      .where(
        chainIds.length === 0
          ? isNull(term.spaceId)
          : or(isNull(term.spaceId), inArray(term.spaceId, chainIds)),
      )
      .orderBy(asc(term.name), asc(term.entityId)),
  )
  const entering =
    filter === 'all'
      ? rows
      : rows.filter((t) => {
          const haystack = filter.haystack.toLowerCase()
          const named = [t.name, ...t.aliases]
            .map((s) => s.toLowerCase())
            .filter(Boolean)
            .some((n) => haystack.includes(n))
          return t.spaceId === null ? named : filter.scopedAlways || named
        })
  const onPath = (p: string, f: string) => f === p || f.startsWith(`${p}.`)
  // The nearest scoped definition of each word on each path speaks for it.
  const nearest = new Set<string>()
  for (const f of filed) {
    const byWord = new Map<string, { entityId: string; depth: number }>()
    for (const t of entering) {
      if (t.spacePath === null || !onPath(t.spacePath, f)) continue
      const word = t.name.toLowerCase()
      const depth = t.spacePath.split('.').length
      const had = byWord.get(word)
      if (had === undefined || depth > had.depth)
        byWord.set(word, { entityId: t.entityId, depth })
    }
    for (const { entityId } of byWord.values()) nearest.add(entityId)
  }
  return entering.flatMap((t): Array<StandingTerm> => {
    if (t.spaceId !== null && !nearest.has(t.entityId)) return []
    return [
      {
        id: t.entityId,
        name: t.name,
        definition: t.definitionMd,
        source:
          t.spaceId === null || t.spaceName === null
            ? { kind: 'workspace' }
            : {
                kind: 'space',
                spaceId: t.spaceId,
                name: t.spaceName,
                label: t.spaceName,
              },
      },
    ]
  })
})

/**
 * The one read of what a context stands on along some paths, every row
 * whole and in reading order: the mandate the reader may read; each live
 * space's criteria nearest first; the memory its {@link ContextAudience}
 * may read (theirs, each space's nearest first, the fund's); the terms
 * `terms` lets in. The assembler cuts and ranks these; a person reads them
 * as they are.
 */
export const standingRead = Effect.fn('standingRead')(function* (
  along: { chain: Spaces; filed: ReadonlyArray<string> },
  opts: { readerId: string; audience: ContextAudience; terms: TermFilter },
): Effect.fn.Return<StandingRead, ContextQueryFailed> {
  const active = yield* readableMandateOf(opts.readerId)
  const spaces = nearestFirst(along.chain, along.filed)
  const sources = yield* spaceSourcesOf(spaces)
  return {
    mandate: active,
    criteria: yield* criteriaOf(spaces, sources),
    memory: yield* memoryOf(spaces, sources, opts),
    terms: yield* termsOf(along.chain, along.filed, opts.terms),
  }
})

/**
 * The live chain and path of one space, as {@link standingRead} reads
 * along it; not found when it has no space row.
 */
export const alongSpace = Effect.fn('alongSpace')(function* (spaceId: string) {
  const at = (yield* query(() =>
    db
      .select({ path: space.path })
      .from(space)
      .where(eq(space.entityId, spaceId)),
  )).at(0)
  if (at === undefined)
    return yield* new ContextEntityNotFound({
      id: spaceId,
      message: 'Space not found',
    })
  return { chain: yield* liveChainOf([at.path]), filed: [at.path] }
})

/**
 * A criteria or memory line as a standing item: `Criteria · Energy ›
 * Storage: <text>`, the text cut to {@link LINE_MAX}.
 */
export const lineItem = (
  kind: 'criteria' | 'guidance',
  l: StandingLine,
): Candidate => {
  const where = l.source
  const spaceId = where.kind === 'space' ? where.spaceId : null
  return {
    ref: ref.line(l.id),
    kind,
    text: `${lineLabel({ kind, space: where.kind === 'space' ? where.label : null, term: null, personal: where.kind === 'me' })}: ${truncate(l.text, LINE_MAX)}`,
    entityIds: spaceId === null ? [] : [spaceId],
    at: l.createdAt.toISOString(),
    hop: 'standing',
  }
}

/** What a term's definition enters as. */
const TERM_MAX = 600

/**
 * A term as a standing item, a scoped one labelled with its space:
 * `stage (in Aerospace): …`, the definition cut to its share.
 */
export const termItem = (t: StandingTerm): Candidate => ({
  ref: ref.term(t.id),
  kind: 'glossary',
  text: `${t.source.kind === 'space' ? `${t.name} (in ${t.source.name})` : t.name}: ${truncate(t.definition, TERM_MAX)}`,
  entityIds: [t.id],
  at: null,
  hop: 'standing',
})

/** The memos tagged into these spaces that `readerId` may read. */
export const memosTaggedIn = (
  spaceIds: ReadonlyArray<string>,
  readerId: string,
) =>
  query(async () =>
    spaceIds.length === 0
      ? []
      : db
          .select({ spaceId: link.toEntityId, n: note })
          .from(link)
          .innerJoin(note, eq(note.entityId, link.fromEntityId))
          .where(
            and(
              inArray(link.toEntityId, [...spaceIds]),
              eq(link.relation, 'tagged_in'),
              eq(note.kind, 'memo'),
              readableNote(readerId),
            ),
          )
          .orderBy(asc(link.toEntityId), asc(note.entityId)),
  )

/**
 * A note or document row let through, kept for the output invariant;
 * `widened` as `canRead` takes it.
 */
export type NoteGate = {
  visibility: string
  authorId: string | null
  widened?: boolean
}

/** The active mandate, when the reader may read its note. */
const readableMandate = (readerId: string) =>
  query(() =>
    db
      .select({
        id: mandate.id,
        n: note,
        stages: mandate.stages,
        geos: mandate.geos,
        checkMin: mandate.checkMin,
        checkMax: mandate.checkMax,
        currency: mandate.currency,
      })
      .from(mandate)
      .innerJoin(note, eq(note.entityId, mandate.noteEntityId))
      .where(and(eq(mandate.status, 'active'), readableNote(readerId))),
  ).pipe(Effect.map((rows) => rows.at(0) ?? null))

/** Stages, geographies and check size in one line; empty when none is set. */
function mandateHead(m: {
  stages: ReadonlyArray<string>
  geos: ReadonlyArray<string>
  checkMin: number | null
  checkMax: number | null
  currency: string | null
}): string {
  const cur = m.currency ?? 'USD'
  const check =
    m.checkMin != null || m.checkMax != null
      ? `Check ${m.checkMin != null ? fmtMoney(m.checkMin, cur) : '?'}–${m.checkMax != null ? fmtMoney(m.checkMax, cur) : '?'}.`
      : ''
  return [
    m.stages.length ? `Stages: ${m.stages.join(', ')}.` : '',
    m.geos.length ? `Geos: ${m.geos.join(', ')}.` : '',
    check,
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * The active mandate's head line, when the reader may read its note; null
 * when there is none, it is unreadable or it sets nothing. Never the memo.
 */
export const mandateHeadProgram = Effect.fn('mandateHeadProgram')(function* (
  readerId: string,
) {
  const m = yield* readableMandate(readerId)
  if (m === null) return null
  const head = mandateHead(m)
  return head === '' ? null : head
})

/** The active mandate as it enters a context, when the reader may read it. */
const readableMandateOf = (readerId: string) =>
  readableMandate(readerId).pipe(
    Effect.map((m): StandingMandate | null =>
      m === null
        ? null
        : {
            id: m.id,
            head: mandateHead(m),
            text: truncate(m.n.bodyMd, MANDATE_MAX),
            updatedAt: m.n.updatedAt,
            note: {
              entityId: m.n.entityId,
              visibility: m.n.visibility,
              authorId: m.n.authorId,
            },
          },
    ),
  )

/**
 * The mandate as a standing item. Records its note in `noteRows` for the
 * output invariant.
 */
export const mandateItem = (
  m: StandingMandate,
  noteRows: Map<string, NoteGate>,
): Candidate => {
  noteRows.set(m.note.entityId, {
    visibility: m.note.visibility,
    authorId: m.note.authorId,
  })
  return {
    ref: ref.mandate(m.id),
    kind: 'mandate',
    text: `Mandate: ${m.head}\n${m.text}`.trim(),
    entityIds: [],
    at: m.updatedAt.toISOString(),
    hop: 'standing',
  }
}

const MANDATE_MAX = 2000

/** A line ref that could name a row; any other names nothing to check. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Rank, then hold the output to `canRead` and to its audience: a private
 * note the reader may not read, a person's memory line read by anyone else,
 * or any person's line in a `shared` context is a leak. Line owners are
 * re-read rather than trusted, and an admin gets no exception. A hit means
 * a fetch lost its filter, a bug rather than a policy decision.
 */
export const rankChecked = Effect.fn('rankChecked')(function* (
  candidates: ReadonlyArray<Candidate>,
  noteRows: ReadonlyMap<string, NoteGate>,
  opts: {
    user: { id: string }
    audience: ContextAudience
    asOf: string
    budgetChars: number
  },
): Effect.fn.Return<RankResult, ContextLeak | ContextQueryFailed> {
  const result = rank(candidates, {
    asOf: opts.asOf,
    budgetChars: opts.budgetChars,
  })
  for (const item of result.items)
    for (const id of item.entityIds) {
      const row = noteRows.get(id)
      if (row && !canRead(opts.user, row))
        return yield* new ContextLeak({
          ref: item.ref,
          message: 'canRead refused an assembled item',
        })
    }
  const lineIds = new Map<string, string>()
  for (const item of result.items) {
    const p = parseRef(item.ref)
    if (p?.kind === 'line' && UUID.test(p.id)) lineIds.set(p.id, item.ref)
  }
  if (lineIds.size > 0)
    for (const l of yield* query(() => lineOwners(db, [...lineIds.keys()])))
      if (
        l.userId !== null &&
        (opts.audience === 'shared' || l.userId !== opts.user.id)
      )
        return yield* new ContextLeak({
          ref: lineIds.get(l.id) ?? ref.line(l.id),
          message:
            opts.audience === 'shared'
              ? 'A person’s memory reached a context built for a shared result'
              : 'Another person’s memory reached a context',
        })
  return result
})

/**
 * The output invariant of `excludeSensitive`: no item cut from a chunk
 * stamped `sensitive` may leave — a document chunk, or a judgment-memory
 * note or close_reason. Re-reads the stamps rather than trusting the
 * fetch; a hit means a fetch lost its filter, a bug like `rankChecked`'s.
 */
export const sensitiveChecked = Effect.fn('sensitiveChecked')(function* (
  items: ReadonlyArray<Pick<Candidate, 'ref' | 'hop'>>,
): Effect.fn.Return<void, ContextQueryFailed | ContextLeak> {
  const cut: Array<SQL> = []
  for (const item of items) {
    const p = parseRef(item.ref)
    if (p?.kind === 'doc')
      cut.push(
        sql`(${chunk.entityId} = ${p.entityId}::uuid and ${chunk.sourceKind} = 'document' and ${chunk.idx} = ${p.idx})`,
      )
    else if (item.hop === 'similar' && p?.kind === 'note')
      cut.push(
        sql`(${chunk.entityId} = ${p.entityId}::uuid and ${chunk.sourceKind} = 'note')`,
      )
    else if (item.hop === 'similar' && p?.kind === 'attr')
      cut.push(
        sql`(${chunk.entityId} = ${p.entityId}::uuid and ${chunk.sourceKind} = 'attribute' and ${chunk.sourceKey} = ${p.slug})`,
      )
  }
  if (cut.length === 0) return
  const hit = (yield* query(() =>
    db
      .select({
        entityId: chunk.entityId,
        sourceKind: chunk.sourceKind,
        sourceKey: chunk.sourceKey,
        idx: chunk.idx,
      })
      .from(chunk)
      .where(and(eq(chunk.sensitive, true), or(...cut)))
      .orderBy(asc(chunk.entityId), asc(chunk.idx))
      .limit(1),
  )).at(0)
  if (hit === undefined) return
  return yield* new ContextLeak({
    ref:
      hit.sourceKind === 'document'
        ? ref.doc(hit.entityId, hit.idx)
        : hit.sourceKind === 'note'
          ? ref.note(hit.entityId)
          : ref.attr(hit.entityId, hit.sourceKey),
    message: 'A chunk stamped sensitive reached an excludeSensitive assembly',
  })
})

/** Every entity id the ranked items are about, the seed's first. */
export const revealed = (
  seedId: string,
  items: ReadonlyArray<{ entityIds: ReadonlyArray<string> }>,
  more: ReadonlyArray<string> = [],
): ReadonlyArray<string> => [
  ...new Set([seedId, ...items.flatMap((i) => i.entityIds), ...more]),
]
