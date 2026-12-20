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
} from '@spaces/db/schema'
import { lineLabel } from '../../context/cite'
import { ContextLeak, ContextQueryFailed } from '../../context/errors'
import { rank } from '../../context/rank'
import type { Candidate, RankResult } from '../../context/rank'
import { parseRef, ref } from '../../context/ref'
import { truncate } from '../../context/render'
import { fmtMoney } from '../../portfolio/format'
import { canRead } from '../../read-policy'
import { documentWidenedSql, noteWidenedSql } from '../read/can-read-sql'
import { liveCriteriaOn, liveGuidanceFor } from '../standing/read'

/**
 * The builders the assembler, its space subject and the watch brief share:
 * the live ancestor chain of some spaces, the memos tagged into them, the
 * mandate, and the ranked, `canRead`-checked output.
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

/** What a criteria or guidance line enters as, before the ranker's share. */
export const LINE_MAX = 280

/**
 * The standing lines a question reads from some spaces, as standing items:
 * - each space's live criteria, in the order given (nearest first);
 * - with `guidance`, the reader's own guidance, then each space's in the
 *   same order, then the fund's. Another member's personal line is never
 *   read.
 * Each is `Criteria · Energy › Storage: <text>`, the text cut to
 * {@link LINE_MAX}; the ranker decides how many stand.
 */
export const standingLinesOf = Effect.fn('standingLinesOf')(function* (
  spaces: ReadonlyArray<{ id: string; path: string }>,
  opts: { readerId: string; guidance: boolean },
) {
  const out: Array<Candidate> = []
  const ids = spaces.map((s) => s.id)
  const names = yield* spaceNamesAbove(spaces.map((s) => s.path))
  const labelOf = new Map(spaces.map((s) => [s.id, pathLabel(s.path, names)]))
  const line = (
    kind: 'criteria' | 'guidance',
    l: { id: string; text: string; createdAt: Date },
    where: { spaceId: string | null; personal: boolean },
  ): Candidate => {
    const on =
      where.spaceId === null ? null : (labelOf.get(where.spaceId) ?? null)
    return {
      ref: ref.line(l.id),
      kind,
      text: `${lineLabel({ kind, space: on, term: null, personal: where.personal })}: ${truncate(l.text, LINE_MAX)}`,
      entityIds: where.spaceId === null ? [] : [where.spaceId],
      at: l.createdAt.toISOString(),
      hop: 'standing',
    }
  }

  if (ids.length > 0) {
    const criteria = yield* query(() => liveCriteriaOn(db, ids))
    for (const s of spaces) {
      const c = criteria.find((r) => r.spaceId === s.id)
      if (c !== undefined)
        out.push(line('criteria', c, { spaceId: s.id, personal: false }))
    }
  }
  if (!opts.guidance) return out

  const guidance = yield* query(() => liveGuidanceFor(db, opts.readerId, ids))
  for (const g of guidance)
    if (g.userId === opts.readerId)
      out.push(line('guidance', g, { spaceId: null, personal: true }))
  for (const s of spaces)
    for (const g of guidance)
      if (g.userId === null && g.spaceId === s.id)
        out.push(line('guidance', g, { spaceId: s.id, personal: false }))
  for (const g of guidance)
    if (g.userId === null && g.spaceId === null)
      out.push(line('guidance', g, { spaceId: null, personal: false }))
  return out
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

/**
 * The active mandate as a standing item, when the reader may read its note.
 * Records its note in `noteRows` for the output invariant.
 */
export const mandateCandidate = Effect.fn('mandateCandidate')(function* (
  readerId: string,
  noteRows: Map<string, NoteGate>,
) {
  const m = (yield* query(() =>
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
  )).at(0)
  if (!m) return null
  noteRows.set(m.n.entityId, {
    visibility: m.n.visibility,
    authorId: m.n.authorId,
  })
  const cur = m.currency ?? 'USD'
  const check =
    m.checkMin != null || m.checkMax != null
      ? `Check ${m.checkMin != null ? fmtMoney(m.checkMin, cur) : '?'}–${m.checkMax != null ? fmtMoney(m.checkMax, cur) : '?'}.`
      : ''
  const head = [
    m.stages.length ? `Stages: ${m.stages.join(', ')}.` : '',
    m.geos.length ? `Geos: ${m.geos.join(', ')}.` : '',
    check,
  ]
    .filter(Boolean)
    .join(' ')
  const c: Candidate = {
    ref: ref.mandate(m.id),
    kind: 'mandate',
    text: `Mandate: ${head}\n${truncate(m.n.bodyMd, MANDATE_MAX)}`.trim(),
    entityIds: [],
    at: m.n.updatedAt.toISOString(),
    hop: 'standing',
  }
  return c
})

const MANDATE_MAX = 2000

/**
 * Rank, then hold the output to `canRead`: a hit means a fetch lost its
 * filter, a bug rather than a policy decision.
 */
export const rankChecked = Effect.fn('rankChecked')(function* (
  candidates: ReadonlyArray<Candidate>,
  noteRows: ReadonlyMap<string, NoteGate>,
  opts: { user: { id: string }; asOf: string; budgetChars: number },
): Effect.fn.Return<RankResult, ContextLeak> {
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
