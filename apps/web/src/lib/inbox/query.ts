import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read in an inbox module. One class for the directory's
 * database reads, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class InboxReadFailed extends Schema.TaggedError<InboxReadFailed>()(
  'InboxReadFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
export const inboxReadFailed = (cause: unknown) =>
  new InboxReadFailed({
    cause,
    message: FAILURE_LINES.inbox,
  })

/** A database call inside an inbox program. */
export const inboxRead = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: inboxReadFailed })
