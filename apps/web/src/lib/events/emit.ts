import { Effect } from 'effect'
import { drainOutbox } from '@spaces/core/writes/events/outbox'
import { webOutboxEnqueue } from '#/lib/enqueue-live'

/**
 * The web process's drain, run right after a write that recorded domain
 * events has committed: the outbox's undispatched rows go out through
 * `webOutboxEnqueue` and are stamped. Whatever it leaves, the worker's minute
 * sweep delivers. Never fails.
 */
export const drainEventsProgram = Effect.fn('drainEvents')(function* () {
  yield* drainOutbox().pipe(Effect.provide(webOutboxEnqueue))
})

/** `drainEventsProgram` for a caller that is not an Effect program. */
export function drainEvents(): Promise<void> {
  return Effect.runPromise(drainEventsProgram())
}
