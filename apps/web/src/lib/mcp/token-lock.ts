import { Effect, Semaphore } from 'effect'

/**
 * One holder at a time per key, in this process. A key's entry lives while
 * anything holds or waits on it and is dropped when the last one leaves, so
 * the map is only as large as the keys in flight. Different keys never wait
 * on each other. The holder's exit, failure or interruption alike, frees
 * the key.
 */
export function makeKeyedLock() {
  const held = new Map<string, { lock: Semaphore.Semaphore; users: number }>()
  const withKey =
    (key: string) =>
    <TValue, TError, TNeeds>(
      self: Effect.Effect<TValue, TError, TNeeds>,
    ): Effect.Effect<TValue, TError, TNeeds> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = held.get(key) ?? {
            lock: Semaphore.makeUnsafe(1),
            users: 0,
          }
          entry.users += 1
          held.set(key, entry)
          return entry
        }),
        (entry) => entry.lock.withPermit(self),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1
            if (entry.users === 0) held.delete(key)
          }),
      )
  return { withKey, size: () => held.size }
}
