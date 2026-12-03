import { Effect, Schema } from 'effect'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, link, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { NoteNotFound } from '#/lib/notes/delete'
import { notesQueryFailed } from '#/lib/notes/query'
import type { NotesQueryFailed } from '#/lib/notes/query'
import { canRead } from '#/lib/server/shared'

/**
 * Filing a note against a record, from the note's end: `link(tagged_in,
 * manual)`, the same stamp `createNoteProgram` writes, so both are one row.
 * - Unfiling removes the `tagged_in` row only; a `mentions` row to the same
 *   record survives, moving the note to "Mentions this".
 * - The target allowlist is enforced here; the picker's filter is a
 *   convenience, never the rule. `mandate` is not an entity, so never a target.
 */

/** The kinds a note may be filed against. `space` files the other way. */
export const FILING_TARGET_KINDS = [
  'company',
  'person',
  'deal',
  'custom',
] as const

export function isFilingTargetKind(kind: string): boolean {
  return FILING_TARGET_KINDS.some((k) => k === kind)
}

/**
 * The target is not one a note can be filed against. Carries the sentence
 * rather than a code: each refusal has its own reason, and the dialog-less
 * chip row has nowhere to look one up.
 */
export class FilingTargetRejected extends Schema.TaggedError<FilingTargetRejected>()(
  'FilingTargetRejected',
  { reason: Schema.String },
) {
  override message: string = this.reason
}

export type NoteFilingFailure =
  NoteNotFound | NotesQueryFailed | FilingTargetRejected

/**
 * Why a kind is refused, in the words that say what to do instead. The
 * default covers `term` and anything a later kind adds.
 */
const KIND_REFUSAL: Record<string, string> = {
  space: 'A space is not a record: file the note under it as a space.',
  note: 'A note is not filed under another note; mention it instead.',
  document: 'A document is filed under a record, not under a note.',
}

/** The sentence the client is shown. */
export function noteFilingMessage(failure: unknown): string {
  if (failure instanceof FilingTargetRejected) return failure.reason
  if (failure instanceof NoteNotFound) return 'Note not found'
  return 'Could not change this note’s filing'
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => notesQueryFailed(cause),
  })

/**
 * A missing note and one you cannot read answer alike: a distinct error would
 * confirm someone else's private note exists. Not author-only; a shared note
 * is team-editable, as in `saveNote` and `setNoteKind`.
 */
const readNote = Effect.fn('filing.readNote')(function* (
  userId: string,
  id: string,
): Effect.fn.Return<void, NoteNotFound | NotesQueryFailed> {
  const rows = yield* query(() =>
    db
      .select({ authorId: note.authorId, visibility: note.visibility })
      .from(note)
      .where(eq(note.entityId, id)),
  )
  const row = rows.at(0)
  if (!row || !canRead({ id: userId }, row))
    return yield* new NoteNotFound({ id })
})

/**
 * The note half of a space filing: a note among `entityIds` the member may
 * not read is refused as `readNote` refuses it, and any other entity passes
 * untouched, because records join spaces through the same writes.
 */
export const readIfNotes = Effect.fn('filing.readIfNotes')(function* (
  userId: string,
  entityIds: ReadonlyArray<string>,
): Effect.fn.Return<void, NoteNotFound | NotesQueryFailed> {
  const rows = yield* query(() =>
    db
      .select({
        id: note.entityId,
        authorId: note.authorId,
        visibility: note.visibility,
      })
      .from(note)
      .where(inArray(note.entityId, [...entityIds])),
  )
  const hidden = rows.find((row) => !canRead({ id: userId }, row))
  if (hidden) return yield* new NoteNotFound({ id: hidden.id })
})

/**
 * The target half of the check. Four refusals, each with its own sentence:
 * the note itself, a target that is gone, a target merged away (filing
 * against a tombstone would hide the note on the record that survived), and
 * a kind that does not take filings.
 */
const readTarget = Effect.fn('filing.readTarget')(function* (
  noteId: string,
  targetId: string,
): Effect.fn.Return<void, NotesQueryFailed | FilingTargetRejected> {
  if (targetId === noteId)
    return yield* new FilingTargetRejected({
      reason: 'A note cannot be filed under itself.',
    })

  const rows = yield* query(() =>
    db
      .select({
        kind: entity.kind,
        name: entity.canonicalName,
        mergedIntoId: entity.mergedIntoId,
      })
      .from(entity)
      .where(eq(entity.id, targetId)),
  )
  const row = rows.at(0)
  if (!row)
    return yield* new FilingTargetRejected({
      reason: 'That record no longer exists.',
    })
  if (row.mergedIntoId !== null)
    return yield* new FilingTargetRejected({
      reason: `“${row.name}” was merged into another record — file the note against that one.`,
    })
  if (!isFilingTargetKind(row.kind))
    return yield* new FilingTargetRejected({
      reason:
        KIND_REFUSAL[row.kind] ??
        `A note is filed under a company, person, deal or custom record — not a ${row.kind}.`,
    })
})

/**
 * File one note against one record. `{ filed: false }` means the edge was
 * already there: not an error, and no activity row for a non-event.
 */
export const fileNoteAgainstProgram = Effect.fn('fileNoteAgainstProgram')(
  function* (
    userId: string,
    noteId: string,
    targetId: string,
  ): Effect.fn.Return<{ filed: boolean }, NoteFilingFailure> {
    yield* readNote(userId, noteId)
    yield* readTarget(noteId, targetId)

    return yield* query(() =>
      db.transaction(async (tx) => {
        const inserted = await tx
          .insert(link)
          .values({
            fromEntityId: noteId,
            toEntityId: targetId,
            relation: 'tagged_in',
            source: 'manual',
            createdBy: userId,
          })
          .onConflictDoNothing()
          .returning({ id: link.id })
        if (inserted.length === 0) return { filed: false }
        // Subject is the record, object is the note — the shape
        // `note.created` already writes when a note is born on a record, so
        // the record's timeline reads it without a second join rule.
        await tx.insert(activity).values({
          actorId: userId,
          verb: 'note.filed',
          subjectEntityId: targetId,
          objectEntityId: noteId,
        })
        return { filed: true }
      }),
    )
  },
)

/**
 * Remove one filing: the `tagged_in` row only; a `mentions` row survives.
 * No target check: an existing filing must stay removable whatever its target
 * has become (a target merged away would otherwise leave a stuck chip).
 * `{ unfiled: false }` means there was no filing to remove.
 */
export const unfileNoteFromProgram = Effect.fn('unfileNoteFromProgram')(
  function* (
    userId: string,
    noteId: string,
    targetId: string,
  ): Effect.fn.Return<{ unfiled: boolean }, NoteFilingFailure> {
    yield* readNote(userId, noteId)

    return yield* query(() =>
      db.transaction(async (tx) => {
        const removed = await tx
          .delete(link)
          .where(
            and(
              eq(link.fromEntityId, noteId),
              eq(link.toEntityId, targetId),
              eq(link.relation, 'tagged_in'),
            ),
          )
          .returning({ id: link.id })
        if (removed.length === 0) return { unfiled: false }
        await tx.insert(activity).values({
          actorId: userId,
          verb: 'note.unfiled',
          subjectEntityId: targetId,
          objectEntityId: noteId,
        })
        return { unfiled: true }
      }),
    )
  },
)
