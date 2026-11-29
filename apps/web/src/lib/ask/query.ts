import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'

/** A failed read or write of Ask's store; the cause stays on the server. */
export class AskQueryFailed extends Schema.TaggedError<AskQueryFailed>()(
  'AskQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ask
}

export const askQuery = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new AskQueryFailed({ cause }),
  })
