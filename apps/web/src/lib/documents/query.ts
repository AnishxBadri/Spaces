import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a documents module. One class for the
 * directory's database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class DocumentsQueryFailed extends Schema.TaggedError<DocumentsQueryFailed>()(
  'DocumentsQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
export const documentsQueryFailed = (cause: unknown) =>
  new DocumentsQueryFailed({
    cause,
    message: FAILURE_LINES.files,
  })

/** A database call inside a documents program. */
export const documentsQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: documentsQueryFailed })
