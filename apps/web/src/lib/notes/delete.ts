import { Effect, Schema } from 'effect'
import { notesQueryFailed } from './query'
import type { NotesQueryFailed } from './query'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, entitySpace, link, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import {
  Blocked,
  deleteEntityProgram,
  deleteRefusalProgram,
} from '@spaces/core/writes/entities/delete'
import type { DeleteQueryFailed } from '@spaces/core/writes/entities/delete'
import { canRead } from '#/lib/server/shared'
import { isFilingTargetKind } from './filing'

/**
 * Note deletion: hard delete, no trash, like documents and terms.
 * - The note and entity rows go; what the note fed survives, because
 *   `deleteEntityProgram` walks ENTITY_REFS (`link`, `entity_space`,
 *   `activity` cascade; `mandate.note` is `block` and refuses by name first).
 * - Each record and space it was filed under keeps a History line naming
 *   who deleted which note, written in the same transaction. A private
 *   note leaves none: the line would print its title to everyone.
 * - Both programs read through `readNote`, so someone else's private note
 *   answers "Note not found" rather than confirming it exists.
 */

/** The note is not there, or not yours to read. The two are one answer. */
export class NoteNotFound extends Schema.TaggedError<NoteNotFound>()(
  'NoteNotFound',
  { id: Schema.String },
) {
  override message = 'Note not found'
}

export type NoteDeleteFailure =
  NoteNotFound | NotesQueryFailed | Blocked | DeleteQueryFailed

/**
 * The sentence the client is shown. A `Blocked` answers in the registry's words, which is why
 * `DeleteStrategy.reason` is written as a sentence about the data.
 */
export function noteDeleteMessage(failure: unknown): string {
  if (failure instanceof Blocked) return failure.reason
  if (failure instanceof NoteNotFound) return 'Note not found'
  return 'Could not delete this note'
}

/** A record's or a space's part in the note: where it is filed, or named in it. */
export type NoteLeaveRole = 'filed' | 'mentioned'

/** One record or space the note leaves: the confirm's ledger row. */
export type NoteLeave = {
  readonly name: string
  /** The entity's kind (`company`, `custom`…), or `space`. */
  readonly kind: string
  readonly role: NoteLeaveRole
}

export type NoteDeleteImpact = {
  title: string
  /** What it is filed under (records, then spaces), then the records it mentions. */
  leaves: Array<NoteLeave>
  /** Set when the registry would refuse; the dialog says this instead of offering Delete. */
  blockedReason: string | null
}

/** The History verb a delete writes on each record and space the note was filed under. */
export const NOTE_DELETED = 'note.deleted'

const readNote = Effect.fn('readNote')(function* (
  userId: string,
  id: string,
): Effect.fn.Return<
  { title: string; isPrivate: boolean },
  NoteNotFound | NotesQueryFailed
> {
  const rows = yield* Effect.tryPromise({
    try: () =>
      db
        .select({
          title: note.title,
          authorId: note.authorId,
          visibility: note.visibility,
        })
        .from(note)
        .where(eq(note.entityId, id)),
    catch: (cause) => notesQueryFailed(cause),
  })
  const row = rows.at(0)
  // "Not found" on purpose, the same collapse `getNote` makes: a distinct
  // error would confirm that someone else's private note exists.
  if (!row || !canRead({ id: userId }, row))
    return yield* new NoteNotFound({ id })
  return { title: row.title, isPrivate: row.visibility === 'private' }
})

/**
 * What deleting this note would take with it, and what would refuse it —
 * asked before the confirm dialog opens, so the dialog can name both. The
 * delete re-asks the refusal question inside its own transaction; this is
 * what the user reads, never what the server trusts.
 */
export const noteDeleteImpactProgram = Effect.fn('noteDeleteImpactProgram')(
  function* (
    userId: string,
    id: string,
  ): Effect.fn.Return<NoteDeleteImpact, NoteDeleteFailure> {
    const { title } = yield* readNote(userId, id)

    const spaces = yield* Effect.tryPromise({
      try: () =>
        db
          .select({ name: entity.canonicalName })
          .from(entitySpace)
          .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
          .where(eq(entitySpace.entityId, id))
          .orderBy(asc(entity.canonicalName)),
      catch: (cause) => notesQueryFailed(cause),
    })

    const records = yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            id: entity.id,
            name: entity.canonicalName,
            kind: entity.kind,
            relation: link.relation,
          })
          .from(link)
          .innerJoin(entity, eq(entity.id, link.toEntityId))
          .where(
            and(
              eq(link.fromEntityId, id),
              inArray(link.relation, ['tagged_in', 'mentions']),
              isNull(entity.mergedIntoId),
            ),
          )
          .orderBy(asc(entity.canonicalName)),
      catch: (cause) => notesQueryFailed(cause),
    })

    const refusal = yield* deleteRefusalProgram(id)

    // A record both filed under and named in the text is one row: filed.
    const filed = records.filter((r) => r.relation === 'tagged_in')
    const filedIds = new Set(filed.map((r) => r.id))
    const mentioned = records.filter(
      (r, i) =>
        r.relation === 'mentions' &&
        !filedIds.has(r.id) &&
        isFilingTargetKind(r.kind) &&
        records.findIndex((x) => x.id === r.id) === i,
    )
    return {
      title,
      leaves: [
        ...filed.map((r) => ({
          name: r.name,
          kind: r.kind,
          role: 'filed' as const,
        })),
        ...spaces.map((sp) => ({
          name: sp.name,
          kind: 'space',
          role: 'filed' as const,
        })),
        ...mentioned.map((r) => ({
          name: r.name,
          kind: r.kind,
          role: 'mentioned' as const,
        })),
      ],
      blockedReason: refusal === null ? null : refusal.reason,
    }
  },
)

/**
 * Delete one note. `{ deleted: false }` means it was already gone — a second
 * click is the same outcome, not an error.
 */
export const deleteNoteProgram = Effect.fn('deleteNoteProgram')(function* (
  userId: string,
  id: string,
): Effect.fn.Return<{ deleted: boolean }, NoteDeleteFailure> {
  const { title, isPrivate } = yield* readNote(userId, id)
  // Inside the delete's transaction, before the filings go: the lines name
  // each record and space as their subject and keep the title in `meta`,
  // with no object, since a line whose object is the note goes with it.
  return yield* deleteEntityProgram(id, async (tx) => {
    // A record's History is read by everyone who reads the record; a
    // private note's title was only ever its author's to read.
    if (isPrivate) return
    const records = await tx
      .select({ id: link.toEntityId })
      .from(link)
      .where(and(eq(link.fromEntityId, id), eq(link.relation, 'tagged_in')))
    const spaces = await tx
      .select({ id: entitySpace.spaceId })
      .from(entitySpace)
      .where(eq(entitySpace.entityId, id))
    const subjects = [...new Set([...records, ...spaces].map((r) => r.id))]
    if (subjects.length === 0) return
    await tx.insert(activity).values(
      subjects.map((subject) => ({
        actorId: userId,
        verb: NOTE_DELETED,
        subjectEntityId: subject,
        meta: { title: title === '' ? 'Untitled' : title },
      })),
    )
  })
})
