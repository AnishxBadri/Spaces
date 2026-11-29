import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a spaces module. One class for the directory's
 * database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class SpacesQueryFailed extends Schema.TaggedError<SpacesQueryFailed>()(
  'SpacesQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
const spacesQueryFailed = (cause: unknown) =>
  new SpacesQueryFailed({
    cause,
    message: FAILURE_LINES.spaces,
  })

/** A database call inside a spaces program. */
export const spacesQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: spacesQueryFailed })
