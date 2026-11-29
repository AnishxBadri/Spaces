import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a records module. One class for the
 * directory's database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class RecordsQueryFailed extends Schema.TaggedError<RecordsQueryFailed>()(
  'RecordsQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
export const recordsQueryFailed = (cause: unknown) =>
  new RecordsQueryFailed({
    cause,
    message: FAILURE_LINES.records,
  })

/** A database call inside a records program. */
export const recordsQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: recordsQueryFailed })
