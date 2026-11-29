import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * A failed read or write in a portfolio module. One class for the
 * directory's database calls, so a reader learns one name.
 * - `message` is the area's line, the one the reader sees; the driver's text
 *   stays on `cause`, for the server log.
 */
export class PortfolioQueryFailed extends Schema.TaggedError<PortfolioQueryFailed>()(
  'PortfolioQueryFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The failure for a thrown cause. */
export const portfolioQueryFailed = (cause: unknown) =>
  new PortfolioQueryFailed({
    cause,
    message: FAILURE_LINES.portfolio,
  })

/** A database call inside a portfolio program. */
export const portfolioQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: portfolioQueryFailed })
