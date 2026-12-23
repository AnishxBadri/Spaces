import { Effect } from 'effect'
import { and, asc, count, eq } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, note } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { notesScope, notesSearchConditions } from './list-rows'
import type { NotesTab } from './list-view'
import type { NotesFacet, NotesFilters, NotesVisible } from './notes-filter'
import {
  hasSql,
  myPersonSql,
  notesFilterConditions,
  unfiledSql,
  visibleSql,
} from './notes-filter-sql'
import { notesQuery } from './query'

/**
 * The Notes `Filter` panel's counts. Each chip is counted under the open
 * tab, the search and every other facet's filters, with its own facet off:
 * the number it prints is the number of rows the list shows once it alone
 * is on in its facet. Read when the panel opens, never with the list.
 */

export type NotesFacets = {
  /** The `Unfiled` chip's. */
  readonly unfiled: number
  /** The `Me` chip's: the notes the reader wrote. */
  readonly mine: number
  readonly visible: Readonly<Record<NotesVisible, number>>
  readonly has: {
    readonly items: number
    readonly files: number
    /** Null when the reader has no person record: the chip is not offered. */
    readonly mentions: number | null
  }
  /** Every member, with the notes they wrote; the picker's rows. */
  readonly by: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly count: number
  }>
  /** The foot's `43 of 43`: what the filters leave, of the tab and search. */
  readonly shown: number
  readonly total: number
}

export const notesFacetsProgram = Effect.fn('notesFacets')(function* (params: {
  readonly viewer: { readonly id: string }
  readonly tab: NotesTab
  readonly q: string
  readonly filters: NotesFilters
}) {
  const { viewer, filters } = params
  const base = [
    ...notesScope(viewer),
    ...notesSearchConditions(params.tab, params.q.trim()),
  ]
  const where = (except: NotesFacet | null): Array<SQL | undefined> => [
    ...base,
    ...notesFilterConditions(filters, viewer, except),
  ]
  /**
   * How many rows `where(except)` keeps that `condition` also keeps: one
   * chip's count. A workspace's notes are few, so a read per chip is cheap.
   */
  const counted = (except: NotesFacet | null, condition?: SQL) =>
    notesQuery(() =>
      db
        .select({ n: count() })
        .from(note)
        .innerJoin(entity, eq(entity.id, note.entityId))
        .where(and(...where(except), condition)),
    ).pipe(Effect.map((rows) => rows.at(0)?.n ?? 0))

  const unfiled = yield* counted('under', unfiledSql)
  const mine = yield* counted('by', eq(note.authorId, viewer.id))
  const workspace = yield* counted('visible', visibleSql('workspace'))
  const only = yield* counted('visible', visibleSql('private'))
  const items = yield* counted('has', hasSql('items', viewer))
  const files = yield* counted('has', hasSql('files', viewer))
  const person =
    (yield* notesQuery(() =>
      db
        .select({ id: myPersonSql(viewer) })
        .from(user)
        .where(eq(user.id, viewer.id)),
    )).at(0)?.id ?? null
  const mentions =
    person === null ? null : yield* counted('has', hasSql('mentions', viewer))
  const shown = yield* counted(null)
  const total =
    (yield* notesQuery(() =>
      db
        .select({ n: count() })
        .from(note)
        .innerJoin(entity, eq(entity.id, note.entityId))
        .where(and(...base)),
    )).at(0)?.n ?? 0
  const writers = yield* notesQuery(() =>
    db
      .select({ id: note.authorId, n: count() })
      .from(note)
      .innerJoin(entity, eq(entity.id, note.entityId))
      .where(and(...where('by')))
      .groupBy(note.authorId),
  )
  const members = yield* notesQuery(() =>
    db
      .select({ id: user.id, name: user.name, banned: user.banned })
      .from(user)
      .orderBy(asc(user.name)),
  )

  const wrote = new Map(writers.map((w) => [w.id, w.n]))
  return {
    unfiled,
    mine,
    visible: { workspace, private: only },
    has: { items, files, mentions },
    // A member who can no longer sign in is offered only for what they wrote.
    by: members
      .filter((m) => m.banned !== true || wrote.has(m.id))
      .map((m) => ({ id: m.id, name: m.name, count: wrote.get(m.id) ?? 0 })),
    shown,
    total,
  } satisfies NotesFacets
})
