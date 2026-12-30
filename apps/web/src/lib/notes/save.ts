import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, note } from '@spaces/db/schema'
import type { Json } from '@spaces/core/json'
import {
  syncExtractedMentions,
  termMentionsIn,
} from '#/lib/glossary/link-terms'
import type { MentionDiff } from '#/lib/glossary/link-terms'
import { NoteNotFound } from '#/lib/notes/delete'
import { notesQueryFailed } from '#/lib/notes/query'
import type { NotesQueryFailed } from '#/lib/notes/query'
import { canRead } from '@spaces/core/read-policy'
import { noteSource } from '@spaces/core/writes/ai/chunk-sources'
import { enqueueSourceEmbed } from '#/lib/ai/enqueue-embed'
import { placeAfterNoteProgram } from '#/lib/spaces/place-enqueue'

/**
 * Saving a note: title, body and extracted `mentions` edges in one transaction.
 * - The edges have two authors, the client's `[[mention]]` chips and the
 *   glossary matcher over `body_md`; one diff over their union, since two
 *   diffs would delete each other's rows. Manual `mentions` rows are never
 *   touched.
 * - After commit every save queues a re-embed (the title is chunked too);
 *   `chunk.embed` coalesces autosave bursts. Private notes are chunked; the
 *   read rule lives where chunks are read.
 * - A shared note's save also sends the filing chain for each company it is
 *   filed on; `entity.place` coalesces the same bursts per company.
 */

export type SaveNoteInput = {
  id: string
  title: string
  /** Absent = a title-only save; the body and its edges stay untouched. */
  body?: {
    bodyJson: Array<Json>
    bodyMd: string
    /** Entity ids mentioned in the doc, extracted client-side from JSON. */
    mentionIds: Array<string>
  }
}

export type SaveNoteResult = {
  savedAt: string
  /** `null` for a title-only save, which does not sync edges. */
  mentions: MentionDiff | null
}

/** The sentence the client is shown. */
export function noteSaveMessage(failure: unknown): string {
  if (failure instanceof NoteNotFound) return 'Note not found'
  return 'Could not save this note'
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => notesQueryFailed(cause),
  })

export const saveNoteProgram = Effect.fn('saveNoteProgram')(function* (
  userId: string,
  input: SaveNoteInput,
): Effect.fn.Return<SaveNoteResult, NoteNotFound | NotesQueryFailed> {
  // Shared notes are team-editable; private ones are the author's alone.
  const existing = (yield* query(() =>
    db
      .select({ authorId: note.authorId, visibility: note.visibility })
      .from(note)
      .where(eq(note.entityId, input.id)),
  )).at(0)
  if (!existing || !canRead({ id: userId }, existing))
    return yield* new NoteNotFound({ id: input.id })

  const body = input.body
  const mentions = yield* query(() =>
    db.transaction(async (tx) => {
      await tx
        .update(note)
        .set({
          title: input.title,
          updatedAt: new Date(),
          ...(body ? { bodyJson: body.bodyJson, bodyMd: body.bodyMd } : {}),
        })
        .where(eq(note.entityId, input.id))
      await tx
        .update(entity)
        .set({ canonicalName: input.title || 'Untitled' })
        .where(eq(entity.id, input.id))

      if (!body) return null

      const terms = await termMentionsIn(tx, input.id, body.bodyMd)
      return syncExtractedMentions(tx, {
        fromId: input.id,
        wanted: new Set([...body.mentionIds, ...terms]),
        owns: 'all',
        actorId: userId,
      })
    }),
  )

  yield* Effect.promise(() => enqueueSourceEmbed(noteSource(input.id)))
  // A shared note is part of what each company it is filed on is placed by.
  if (existing.visibility === 'shared')
    yield* placeAfterNoteProgram(input.id, userId)

  return { savedAt: new Date().toISOString(), mentions }
})
