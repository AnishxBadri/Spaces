import { Effect } from 'effect'
import { logFailure } from '#/lib/failures'

/**
 * The one Effect → TanStack seam. Server-fn handlers stay async functions; Effect programs run
 * inside them through this adapter. Effect never crosses into React — typed
 * failures reject the promise and surface through the existing server-fn
 * error path.
 * - A failure with a cause is logged here, once, before a handler turns it
 *   into its own sentence and the cause is gone.
 */
export const effectFn =
  <TArgs extends Array<unknown>, TValue, TError>(
    f: (...args: TArgs) => Effect.Effect<TValue, TError>,
  ) =>
  (...args: TArgs): Promise<TValue> =>
    Effect.runPromise(f(...args)).catch((failure: unknown) => {
      logFailure(failure)
      throw failure
    })
