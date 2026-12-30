import { Effect } from 'effect'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  document,
  entity,
  entitySpace,
  note,
  placementCheck,
  space,
  user,
} from '@spaces/db/schema'
import { alias } from 'drizzle-orm/pg-core'
import { parseRef } from '@spaces/core/context/ref'
import { isAppRow } from '@spaces/core/writes/filings/write'
import { linesById } from '@spaces/core/writes/standing/read'
import type { PlacementStrength } from '@spaces/core/writes/filings/write'
import { liveSpaceSql } from './live'
import { spacesQuery } from './query'

/** A criteria line, and the space it is on. */
type Line = { text: string; spaceId: string; spaceName: string }

/** The passage a placement read: a file or a note to open, or the record's own field. */
export type FilingPassage =
  | { kind: 'file' | 'note'; id: string; name: string }
  | { kind: 'attribute'; slug: string }

/**
 * Who a filing stands by. The app's placement carries what it was judged
 * on; a person's filing names them, null for one no person made.
 */
export type FilingBy =
  | {
      by: 'app'
      /** ISO instant it was placed. */
      at: string
      /** The criteria line it was judged against, and the space that line is on. */
      line: Line | null
      /** The example company it resembles. */
      example: { id: string; name: string } | null
      passage: FilingPassage | null
    }
  | { by: 'person'; name: string | null; at: string }

/** One space a record is filed in, as its Spaces section reads it. */
export type RecordFiling = {
  id: string
  name: string
  archived: boolean
  strength: PlacementStrength
  filing: FilingBy
}

const example = alias(entity, 'example')

/**
 * The spaces a record is filed in, for its details column. Filings outlive
 * an archive: an archived space stays in the list with `archived` set, and
 * the rail dims it and offers no action.
 * - A passage names only a shared file or note: the app reads no other, and
 *   one made private since is left out rather than named.
 */
export const recordSpacesProgram = Effect.fn('recordSpacesProgram')(function* (
  entityId: string,
) {
  const rows = yield* spacesQuery(() =>
    db
      .select({
        id: space.entityId,
        name: entity.canonicalName,
        source: entitySpace.source,
        createdBy: entitySpace.createdBy,
        byName: user.name,
        placedAt: entitySpace.placedAt,
        strength: entitySpace.strength,
        reason: entitySpace.reason,
        exampleId: example.id,
        exampleName: example.canonicalName,
        archived: sql<boolean>`not ${liveSpaceSql}`,
      })
      .from(entitySpace)
      .innerJoin(space, eq(space.entityId, entitySpace.spaceId))
      .innerJoin(entity, eq(entity.id, space.entityId))
      .leftJoin(user, eq(user.id, entitySpace.createdBy))
      .leftJoin(
        example,
        and(
          eq(example.id, entitySpace.reasonExampleId),
          isNull(example.mergedIntoId),
        ),
      )
      .where(eq(entitySpace.entityId, entityId))
      .orderBy(asc(entity.canonicalName)),
  )
  const placed = rows.filter(isAppRow)
  const passages = yield* passageNames(
    placed.map((r) => r.reason?.passage ?? null),
  )
  const lines = yield* criteriaLines(
    placed.flatMap((r) =>
      r.reason?.lineId === undefined ? [] : [r.reason.lineId],
    ),
  )
  return rows.map((r): RecordFiling => ({
    id: r.id,
    name: r.name,
    archived: r.archived,
    strength: r.strength,
    filing: isAppRow(r)
      ? {
          by: 'app',
          at: r.placedAt.toISOString(),
          line: lines.get(r.reason?.lineId ?? '') ?? null,
          example:
            r.exampleId === null || r.exampleName === null
              ? null
              : { id: r.exampleId, name: r.exampleName },
          passage: passages(r.reason?.passage ?? null),
        }
      : { by: 'person', name: r.byName, at: r.placedAt.toISOString() },
  }))
})

/** An id read out of jsonb; a malformed one names nothing. */
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

/**
 * The criteria lines placements were judged against, ended ones too, by
 * id, each with the name of the space it is on.
 */
const criteriaLines = Effect.fn('recordSpaces.criteriaLines')(function* (
  ids: ReadonlyArray<string>,
) {
  const unique = [...new Set(ids)].filter(isUuid)
  const lines =
    unique.length === 0
      ? []
      : (yield* spacesQuery(() => linesById(db, unique))).flatMap((l) =>
          l.kind === 'criteria' && l.spaceId !== null
            ? [{ id: l.id, text: l.text, spaceId: l.spaceId }]
            : [],
        )
  const spaceIds = [...new Set(lines.map((l) => l.spaceId))]
  const names =
    spaceIds.length === 0
      ? []
      : yield* spacesQuery(() =>
          db
            .select({ id: entity.id, name: entity.canonicalName })
            .from(entity)
            .where(inArray(entity.id, spaceIds)),
        )
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  const byId = new Map<string, Line>()
  for (const l of lines) {
    const spaceName = nameOf.get(l.spaceId)
    if (spaceName !== undefined)
      byId.set(l.id, { text: l.text, spaceId: l.spaceId, spaceName })
  }
  return byId
})

/**
 * The file or note each passage ref names, read once for all of a record's
 * placements; a field ref names the field. A ref to anything else, or to a
 * source that is gone or private, reads as no passage.
 */
const passageNames = Effect.fn('recordSpaces.passageNames')(function* (
  refs: ReadonlyArray<string | null>,
) {
  const parsed = refs.flatMap((r) => {
    const p = r === null ? null : parseRef(r)
    return p === null ? [] : [p]
  })
  const ids = [
    ...new Set(
      parsed.flatMap((p) =>
        p.kind === 'doc' || p.kind === 'note' || p.kind === 'memo'
          ? [p.entityId]
          : [],
      ),
    ),
  ].filter(isUuid)
  const named =
    ids.length === 0
      ? []
      : yield* spacesQuery(() =>
          db
            .select({
              id: entity.id,
              name: sql<string>`coalesce(${document.filename}, ${entity.canonicalName})`,
              isFile: sql<boolean>`${document.entityId} is not null`,
            })
            .from(entity)
            .leftJoin(document, eq(document.entityId, entity.id))
            .leftJoin(note, eq(note.entityId, entity.id))
            .where(
              and(
                inArray(entity.id, ids),
                isNull(entity.mergedIntoId),
                sql`coalesce(${document.visibility}, ${note.visibility}) = 'shared'`,
              ),
            ),
        )
  const byId = new Map(named.map((n) => [n.id, n]))
  return (ref: string | null): FilingPassage | null => {
    const p = ref === null ? null : parseRef(ref)
    if (p === null) return null
    if (p.kind === 'attr') return { kind: 'attribute', slug: p.slug }
    if (p.kind !== 'doc' && p.kind !== 'note' && p.kind !== 'memo') return null
    const hit = byId.get(p.entityId)
    if (hit === undefined) return null
    return { kind: hit.isFile ? 'file' : 'note', id: hit.id, name: hit.name }
  }
})

/**
 * Whether a company's last placement decision read it and matched no space
 * (fits nowhere), as against nothing read yet (unfiled).
 */
export const fitsNowhereProgram = Effect.fn('fitsNowhereProgram')(function* (
  entityId: string,
) {
  const row = (yield* spacesQuery(() =>
    db
      .select({ outcome: placementCheck.outcome })
      .from(placementCheck)
      .where(eq(placementCheck.entityId, entityId)),
  )).at(0)
  return row?.outcome === 'no_match'
})

/** `recordSpacesProgram` for a caller that is not Effect. */
export function recordSpaces(entityId: string) {
  return Effect.runPromise(recordSpacesProgram(entityId))
}
