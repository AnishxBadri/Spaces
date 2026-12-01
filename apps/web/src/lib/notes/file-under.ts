import { Effect } from 'effect'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, entitySpace, link, note, objectDef } from '@spaces/db/schema'
import {
  BAND_ROWS,
  FILING_KINDS,
  newestRecords,
  offerableRecord,
  recentFilingTargetsProgram,
  recordFields,
  recordOption,
  searchBands,
  spaceTreeProgram,
} from '#/lib/documents/file-under'
import type { FileUnderBand } from '#/lib/documents/file-under'
import { canRead } from '#/lib/server/shared'
import { NAMED_IN_THE_NOTE } from './named-band'
import { notesQuery } from './query'

/**
 * What the `File under…` popover offers for a note, shaped as a file's:
 * what the note is filed under (its ids), and the bands to offer. With
 * nothing typed, `Named in the note` (the records it mentions and is not
 * filed under) then `Recent` (what the reader last filed a note under);
 * typed, the same kind bands a file's search draws.
 * - Outside the server-fn modules: their plain exports ship to the browser.
 * - A note the reader may not read answers nothing, so the popover cannot
 *   tell someone else's private note exists or where it is filed.
 */
export const noteFileUnderOptionsProgram = Effect.fn('noteFileUnderOptions')(
  function* (viewer: { readonly id: string }, noteId: string, q: string) {
    const row = (yield* notesQuery(() =>
      db
        .select({ authorId: note.authorId, visibility: note.visibility })
        .from(note)
        .where(eq(note.entityId, noteId)),
    )).at(0)
    if (row === undefined || !canRead(viewer, row))
      return { filed: [], bands: [] }

    const [records, spaces] = yield* notesQuery(() =>
      Promise.all([
        db
          .select({ id: link.toEntityId })
          .from(link)
          .where(
            and(eq(link.fromEntityId, noteId), eq(link.relation, 'tagged_in')),
          ),
        db
          .select({ id: entitySpace.spaceId })
          .from(entitySpace)
          .where(eq(entitySpace.entityId, noteId)),
      ]),
    )
    const filed = [...records, ...spaces].map((r) => r.id)
    const tree = yield* spaceTreeProgram()
    const typed = q.trim()
    if (typed !== '') return { filed, bands: yield* searchBands(typed, tree) }

    const mentioned = yield* notesQuery(() =>
      db
        .selectDistinct(recordFields)
        .from(link)
        .innerJoin(entity, eq(entity.id, link.toEntityId))
        .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
        .where(
          and(
            eq(link.fromEntityId, noteId),
            eq(link.relation, 'mentions'),
            inArray(entity.kind, [...FILING_KINDS]),
            offerableRecord,
          ),
        )
        .orderBy(asc(entity.canonicalName)),
    )
    const filedIds = new Set(filed)
    const named = mentioned
      .filter((r) => !filedIds.has(r.id))
      .slice(0, BAND_ROWS)
      .map(recordOption)
    const namedIds = new Set(named.map((o) => o.target.entityId))
    const recent = (yield* recentFilingTargetsProgram(
      viewer,
      tree,
      BAND_ROWS + named.length,
      'note',
    ))
      .filter((o) => !namedIds.has(o.target.entityId))
      .slice(0, BAND_ROWS)
    const bands: Array<FileUnderBand> = []
    if (named.length > 0)
      bands.push({ label: NAMED_IN_THE_NOTE, options: named })
    if (recent.length > 0) bands.push({ label: 'Recent', options: recent })
    if (bands.length === 0)
      bands.push({ label: 'Recent', options: yield* newestRecords(BAND_ROWS) })
    return { filed, bands }
  },
)
