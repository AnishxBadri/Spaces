import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import type { FailureArea } from '#/lib/failures'

/**
 * A failed read or write in a server module. One class for every module in
 * this directory, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class ServerQueryFailed extends Schema.TaggedError<ServerQueryFailed>()(
  'ServerQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause, said as `area`'s line. */
export const serverQueryFailed = (cause: unknown, area: FailureArea) =>
  new ServerQueryFailed({ cause, message: FAILURE_LINES[area] })

/** A database call inside a server module's program, failing as `area`. */
export const serverQuery = <T>(run: () => Promise<T>, area: FailureArea) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => serverQueryFailed(cause, area),
  })

/**
 * `serverQuery` bound to a module's reading area, so each call names an area
 * only when it writes: `const query = serverQueryIn('companies')`, then
 * `query(run)` for a read and `query(run, 'saveCompany')` for a write.
 */
export const serverQueryIn =
  (reading: FailureArea) =>
  <T>(run: () => Promise<T>, area: FailureArea = reading) =>
    serverQuery(run, area)
