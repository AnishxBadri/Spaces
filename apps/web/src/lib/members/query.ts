import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a members module. One class for the directory's
 * database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class MembersQueryFailed extends Schema.TaggedError<MembersQueryFailed>()(
  'MembersQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
const membersQueryFailed = (cause: unknown) =>
  new MembersQueryFailed({
    cause,
    message: FAILURE_LINES.members,
  })

/** A database call inside a members program. */
export const membersQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: membersQueryFailed })
