import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a notes module. One class for the directory's
 * database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class NotesQueryFailed extends Schema.TaggedError<NotesQueryFailed>()(
  'NotesQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** An insert came back without the row it wrote. */
export class NoteRowMissing extends Schema.TaggedError<NoteRowMissing>()(
  'NoteRowMissing',
  { message: Schema.String },
) {}

/** The failure for a thrown cause. */
export const notesQueryFailed = (cause: unknown) =>
  new NotesQueryFailed({
    cause,
    message: FAILURE_LINES.notes,
  })

/** A database call inside a notes program. */
export const notesQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: notesQueryFailed })
