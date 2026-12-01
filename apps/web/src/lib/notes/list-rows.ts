import { Effect } from 'effect'
import { and, count, desc, eq, isNull, notExists, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, interaction, note, suggestion } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { ref } from '@spaces/core/context/ref'
import { readTaskPayload } from '@spaces/core/ai/task'
import { documentFilingEdgesProgram } from '#/lib/server/shared'
import { writeUpRef } from '#/lib/tasks/action-items'
import { notePreview } from './excerpt'
import type { NoteFiling, NotesTab } from './list-view'
import type { NoteKind } from './ordering'
import { notesQuery } from './query'
import { notesViaProgram } from './via'
import type { NoteVia } from './via-mark'

/**
 * The Notes page's list: every note the reader may read, last edited
 * first, with what each row prints (its first line, where it is filed, who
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
}

export type NotesList = {
  readonly rows: ReadonlyArray<NotesListRow>
  /** Each tab's count. */
  readonly counts: Readonly<Record<NotesTab, number>>
}

/** How much of a body is read for its first line. */
const FIRST_LINE_BODY = 1000

/** How long the first line is cut; the row truncates it again to its width. */
const FIRST_LINE_CHARS = 140

/** A meeting's or a call's write-up: the note the interaction names. */
const writeUpSql = sql<boolean>`exists (select 1 from ${interaction} where ${interaction.noteId} = ${note.entityId} and ${interaction.kind} in ('meeting', 'call'))`

/** What every read here narrows by: readable, live, and not an email's body. */
function notesScope(viewer: { readonly id: string }): Array<SQL | undefined> {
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

export const notesListProgram = Effect.fn('notesList')(function* (
  params: NotesListParams,
) {
  const { viewer, tab } = params
  const scope = notesScope(viewer)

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
      .where(and(...scope)),
  )).at(0) ?? { all: 0, memos: 0, writeUps: 0 }
  const counts: Record<NotesTab, number> = {
    all: counted.all,
    memos: counted.memos,
    'write-ups': counted.writeUps,
  }

  const rows = yield* notesQuery(() =>
    db
      .select({
        id: note.entityId,
        title: note.title,
        body: sql<string>`left(${note.bodyMd}, ${FIRST_LINE_BODY})`,
        kind: note.kind,
        updatedAt: note.updatedAt,
        authorId: note.authorId,
        author: user.name,
        visibility: note.visibility,
        writeUp: writeUpSql,
      })
      .from(note)
      .innerJoin(entity, eq(entity.id, note.entityId))
      .innerJoin(user, eq(user.id, note.authorId))
      .where(and(...scope, tabCondition(tab)))
      .orderBy(desc(note.updatedAt), desc(note.entityId)),
  )
  if (rows.length === 0) return { rows: [], counts }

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
      writeUp: r.writeUp,
      via: via.get(r.id) ?? null,
      pendingItems: pending.get(r.id) ?? 0,
      // Records lead, then spaces, each by name, as a file's lane reads.
      filed: (filings.get(r.id) ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        kind: e.kind,
      })),
      person:
        r.visibility === 'private'
          ? 'Only you'
          : r.authorId === viewer.id
            ? null
            : r.author,
    })),
    counts,
  }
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
