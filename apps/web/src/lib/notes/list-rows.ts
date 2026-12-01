import { Effect } from 'effect'
import {
  and,
  asc,
  count,
  desc,
  eq,
  isNull,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  entity,
  interaction,
  note,
  noteStar,
  suggestion,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { ref } from '@spaces/core/context/ref'
import { readTaskPayload } from '@spaces/core/ai/task'
import { documentFilingEdgesProgram } from '#/lib/server/shared'
import { writeUpRef } from '#/lib/tasks/action-items'
import { notePreview } from './excerpt'
import type { NoteFiling, NotesTab } from './list-view'
import { NO_NOTES_FILTERS } from './notes-filter'
import type { NotesFilters, NotesSort } from './notes-filter'
import { notesFilterConditions, notesSearchSql } from './notes-filter-sql'
import type { NoteKind } from './ordering'
import { notesQuery } from './query'
import { notesViaProgram } from './via'
import type { NoteVia } from './via-mark'

/**
 * The Notes page's list: every note the reader may read under the open
 * tab, the filters and the search, in the sort's order, with what each row
 * prints (its first line, where it is filed, who
 * wrote it when that is news, a write-up's recorder and pending action
 * items) and the tab counts.
 * - No kind predicate beyond the open tab: every kind is listed.
 * - An email keeps its text in a note row so one gate reads both; that row
 *   is mail, read on the Email page, and is not listed here. A meeting's
 *   write-up is a note and is.
 * - One params object, so a filter, an arrangement or a search is a new
 *   field, not a new program.
 * - Outside the server-fn modules, whose plain exports ship to the browser.
 */

/** What the list is asked for. */
export type NotesListParams = {
  /** Whose list: a note private to someone else is not on it. */
  readonly viewer: { readonly id: string }
  /** The open folder tab. */
  readonly tab: NotesTab
  /** The filters that are on; they narrow the tab counts too. None when absent. */
  readonly filters?: NotesFilters
  /** The rows' order; `Last edited` when absent. */
  readonly sort?: NotesSort
  /** Titles and text; empty or absent reads everything. */
  readonly q?: string
}

export type NotesListRow = {
  readonly id: string
  /** `Untitled` when it has none. */
  readonly title: string
  readonly kind: NoteKind
  /** The note's own text as one line; empty for a note with no words. */
  readonly firstLine: string
  /** ISO 8601, compared lexically: the day it was last edited. */
  readonly updatedAt: string
  /** ISO 8601: the day it was written. */
  readonly createdAt: string
  /** Who wrote it, for the `Written by` bands. */
  readonly author: { readonly id: string; readonly name: string }
  /** The `interaction.note_id` of a meeting or a call. */
  readonly writeUp: boolean
  /** The recorder that wrote it, or null for a note a person wrote. */
  readonly via: NoteVia | null
  /** A write-up's action items nobody has made a task of or skipped. */
  readonly pendingItems: number
  /** Its records, then its spaces, each by name. */
  readonly filed: ReadonlyArray<NoteFiling>
  /**
   * The person lane: `Only you` for a private note, the author for a
   * shared one someone else wrote, null for the reader's own shared note.
   */
  readonly person: string | null
  /**
   * When the reader starred it, ISO 8601, or null: the reader's own mark,
   * never another member's. The tray orders stars newest first by it.
   */
  readonly starredAt: string | null
}

export type NotesList = {
  readonly rows: ReadonlyArray<NotesListRow>
  /** Each tab's count under the filters, whatever the search. */
  readonly counts: Readonly<Record<NotesTab, number>>
  /** The names the filter chips print for the record and the member on. */
  readonly named: {
    readonly under: string | null
    readonly by: string | null
  }
}

/** How much of a body is read for its first line. */
const FIRST_LINE_BODY = 1000

/** How long the first line is cut; the row truncates it again to its width. */
const FIRST_LINE_CHARS = 140

/** A meeting's or a call's write-up: the note the interaction names. */
const writeUpSql = sql<boolean>`exists (select 1 from ${interaction} where ${interaction.noteId} = ${note.entityId} and ${interaction.kind} in ('meeting', 'call'))`

/** What every read here narrows by: readable, live, and not an email's body. */
export function notesScope(viewer: {
  readonly id: string
}): Array<SQL | undefined> {
  return [
    isNull(entity.mergedIntoId),
    // canRead in SQL: shared, or private-and-mine.
    or(eq(note.visibility, 'shared'), eq(note.authorId, viewer.id)),
    notExists(
      db
        .select({ id: interaction.id })
        .from(interaction)
        .where(
          and(
            eq(interaction.noteId, note.entityId),
            eq(interaction.kind, 'email'),
          ),
        ),
    ),
  ]
}

function tabCondition(tab: NotesTab): SQL | undefined {
  switch (tab) {
    case 'all':
      return undefined
    case 'memos':
      return eq(note.kind, 'memo')
    case 'write-ups':
      return writeUpSql
  }
}

/** The open tab and the search, the conditions every read past the scope takes. */
export function notesSearchConditions(
  tab: NotesTab,
  q: string,
): Array<SQL | undefined> {
  return [tabCondition(tab), notesSearchSql(q) ?? undefined]
}

/** The rows' order, then the id for a stable list. */
function orderOf(sort: NotesSort): Array<SQL> {
  switch (sort) {
    case 'edited':
      return [desc(note.updatedAt), desc(note.entityId)]
    case 'newest':
      return [desc(entity.createdAt), desc(note.entityId)]
    case 'oldest':
      return [asc(entity.createdAt), asc(note.entityId)]
    case 'title':
      // An untitled note reads `Untitled`, and sorts where that word does.
      return [
        sql`lower(coalesce(nullif(${note.title}, ''), 'Untitled')) asc`,
        desc(note.updatedAt),
        desc(note.entityId),
      ]
  }
}

export const notesListProgram = Effect.fn('notesList')(function* (
  params: NotesListParams,
) {
  const { viewer, tab } = params
  const filters = params.filters ?? NO_NOTES_FILTERS
  const sort = params.sort ?? 'edited'
  const q = (params.q ?? '').trim()
  const scope = notesScope(viewer)
  // The tab counts follow the filters but not the search, so a search
  // never empties the other tabs' counts.
  const narrowed = [...scope, ...notesFilterConditions(filters, viewer)]

  const counted = (yield* notesQuery(() =>
    db
      .select({
        all: count(),
        memos:
          sql<number>`count(*) filter (where ${note.kind} = 'memo')`.mapWith(
            Number,
          ),
        writeUps: sql<number>`count(*) filter (where ${writeUpSql})`.mapWith(
          Number,
        ),
      })
      .from(note)
      .innerJoin(entity, eq(entity.id, note.entityId))
      .where(and(...narrowed)),
  )).at(0) ?? { all: 0, memos: 0, writeUps: 0 }
  const counts: Record<NotesTab, number> = {
    all: counted.all,
    memos: counted.memos,
    'write-ups': counted.writeUps,
  }
  const named = yield* namedFiltersProgram(filters)

  const rows = yield* notesQuery(() =>
    db
      .select({
        id: note.entityId,
        title: note.title,
        body: sql<string>`left(${note.bodyMd}, ${FIRST_LINE_BODY})`,
        kind: note.kind,
        updatedAt: note.updatedAt,
        createdAt: entity.createdAt,
        authorId: note.authorId,
        author: user.name,
        visibility: note.visibility,
        writeUp: writeUpSql,
        starredAt: noteStar.createdAt,
      })
      .from(note)
      .innerJoin(entity, eq(entity.id, note.entityId))
      .innerJoin(user, eq(user.id, note.authorId))
      // The reader's star only: the pair is the key, so one row at most.
      .leftJoin(
        noteStar,
        and(eq(noteStar.noteId, note.entityId), eq(noteStar.userId, viewer.id)),
      )
      .where(and(...narrowed, ...notesSearchConditions(tab, q)))
      .orderBy(...orderOf(sort)),
  )
  if (rows.length === 0) return { rows: [], counts, named } satisfies NotesList

  const ids = rows.map((r) => r.id)
  const filings = yield* documentFilingEdgesProgram(ids)
  const via = yield* notesViaProgram(ids)
  const pending = yield* pendingItemsProgram(
    rows.filter((r) => r.writeUp).map((r) => r.id),
  )

  return {
    rows: rows.map((r): NotesListRow => ({
      id: r.id,
      title: r.title || 'Untitled',
      kind: r.kind,
      firstLine: notePreview(r.body, FIRST_LINE_CHARS),
      updatedAt: r.updatedAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      author: { id: r.authorId, name: r.author },
      writeUp: r.writeUp,
      via: via.get(r.id) ?? null,
      pendingItems: pending.get(r.id) ?? 0,
      // Records lead, then spaces, each by name, as a file's lane reads.
      filed: (filings.get(r.id) ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        kind: e.kind,
        entityKind: e.kind === 'record' ? e.entityKind : 'space',
      })),
      person:
        r.visibility === 'private'
          ? 'Only you'
          : r.authorId === viewer.id
            ? null
            : r.author,
      starredAt: r.starredAt?.toISOString() ?? null,
    })),
    counts,
    named,
  } satisfies NotesList
})

/** The names of the record or space and the member a filter is on. */
const namedFiltersProgram = Effect.fn('notesList.named')(function* (
  filters: NotesFilters,
) {
  const { under, by } = filters
  const record =
    under === null
      ? undefined
      : (yield* notesQuery(() =>
          db
            .select({ name: entity.canonicalName })
            .from(entity)
            .where(eq(entity.id, under)),
        )).at(0)
  const member =
    by === null
      ? undefined
      : (yield* notesQuery(() =>
          db.select({ name: user.name }).from(user).where(eq(user.id, by)),
        )).at(0)
  return { under: record?.name ?? null, by: member?.name ?? null }
})

/**
 * Each write-up's pending action items: the open `task` suggestions that
 * cite it beside its meeting, the same ones the Tasks page's band, Today
 * and the meeting decide. Adding one as a task or skipping it closes it.
 */
const pendingItemsProgram = Effect.fn('notesList.pending')(function* (
  noteIds: ReadonlyArray<string>,
) {
  const out = new Map<string, number>()
  if (noteIds.length === 0) return out
  const open = yield* notesQuery(() =>
    db
      .select({ refs: suggestion.refs, payload: suggestion.payload })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'task'),
          eq(suggestion.status, 'open'),
          sql`${suggestion.refs} && array[${sql.join(
            noteIds.map((id) => sql`${ref.note(id)}`),
            sql`, `,
          )}]::text[]`,
          // As the Tasks band: an archived record's items wait on its page.
          sql`not exists (select 1 from entity ae where ae.id = ${suggestion.entityId} and ae.archived_at is not null)`,
        ),
      ),
  )
  const wanted = new Set(noteIds)
  for (const s of open) {
    const noteId = writeUpRef(s.refs)
    if (noteId === null || !wanted.has(noteId)) continue
    if (readTaskPayload(s.payload) === null) continue
    out.set(noteId, (out.get(noteId) ?? 0) + 1)
  }
  return out
})

/** {@link notesListProgram}, for a caller that is not a program. */
export const notesList = (params: NotesListParams) =>
  Effect.runPromise(notesListProgram(params))
