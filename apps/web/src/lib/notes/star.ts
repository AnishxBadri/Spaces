import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, note, noteStar } from '@spaces/db/schema'
import { NoteNotFound } from './delete'
import { notesScope } from './list-rows'
import { notesQuery } from './query'

/**
 * A member's star on a note, on or off. Their own mark: it is keyed by the
 * reader, so it follows them to another browser and never shows for anyone
 * else.
 * - Read-gated as the Notes list is: a note the reader may not list (someone
 *   else's private note, an email's body, a merged-away row) answers "Note
 *   not found", the same as one that is not there.
 * - Idempotent both ways: starring a starred note keeps its first star's
 *   time, so the tray's order does not jump.
 * - Outside the server-fn modules, whose plain exports ship to the browser.
 */
export const starNoteProgram = Effect.fn('starNote')(function* (
  viewer: { readonly id: string },
  noteId: string,
  on: boolean,
) {
  const readable = (yield* notesQuery(() =>
    db
      .select({ id: note.entityId })
      .from(note)
      .innerJoin(entity, eq(entity.id, note.entityId))
      .where(and(eq(note.entityId, noteId), ...notesScope(viewer))),
  )).at(0)
  if (readable === undefined) return yield* new NoteNotFound({ id: noteId })
  yield* notesQuery(() =>
    on
      ? db
          .insert(noteStar)
          .values({ userId: viewer.id, noteId })
          .onConflictDoNothing()
      : db
          .delete(noteStar)
          .where(
            and(eq(noteStar.userId, viewer.id), eq(noteStar.noteId, noteId)),
          ),
  )
  return { starred: on }
})
