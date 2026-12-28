import { Deferred, Effect, Exit, Fiber } from 'effect'
import { describe, expect, it } from 'vitest'
import { makeKeyedLock } from './token-lock'

/**
 * The per-token lock on its own: ordering is driven by deferreds the test
 * opens, never by time.
 */

/** Let every runnable fiber take its turn. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow
})

describe('makeKeyedLock', () => {
  it('holds a second holder of one key until the first leaves', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { withKey, size } = makeKeyedLock()
        const gate = yield* Deferred.make<void>()
        const order: Array<string> = []
        const first = yield* Effect.forkChild(
          withKey('alpha')(
            Effect.gen(function* () {
              order.push('first in')
              yield* Deferred.await(gate)
              order.push('first out')
            }),
          ),
        )
        yield* settle
        const second = yield* Effect.forkChild(
          withKey('alpha')(Effect.sync(() => order.push('second in'))),
        )
        yield* settle
        expect(order).toEqual(['first in'])
        expect(size()).toBe(1)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        expect(order).toEqual(['first in', 'first out', 'second in'])
        expect(size()).toBe(0)
      }),
    ))

  it('never makes another key wait', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { withKey, size } = makeKeyedLock()
        const gate = yield* Deferred.make<void>()
        const held = yield* Effect.forkChild(
          withKey('alpha')(Deferred.await(gate)),
        )
        yield* settle
        // Runs to the end while alpha is still held.
        expect(yield* withKey('beta')(Effect.succeed('beta done'))).toBe(
          'beta done',
        )
        expect(size()).toBe(1)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(held)
        expect(size()).toBe(0)
      }),
    ))

  it('a holder that fails, dies or is interrupted frees the key', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { withKey, size } = makeKeyedLock()
        const failed = yield* Effect.exit(withKey('alpha')(Effect.fail('no')))
        expect(Exit.isFailure(failed)).toBe(true)
        const died = yield* Effect.exit(withKey('alpha')(Effect.die('boom')))
        expect(Exit.hasDies(died)).toBe(true)
        const stuck = yield* Effect.forkChild(withKey('alpha')(Effect.never))
        yield* settle
        const waiting = yield* Effect.forkChild(
          withKey('alpha')(Effect.succeed('after')),
        )
        yield* settle
        expect(size()).toBe(1)
        yield* Fiber.interrupt(stuck)
        expect(yield* Fiber.join(waiting)).toBe('after')
        expect(size()).toBe(0)
      }),
    ))

  it('runs n holders of one key one at a time, whatever n', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const n of [1, 2, 7, 30]) {
          const { withKey, size } = makeKeyedLock()
          let inside = 0
          let most = 0
          yield* Effect.all(
            Array.from({ length: n }, (_, i) =>
              withKey(i % 3 === 0 ? 'beta' : 'alpha')(
                Effect.gen(function* () {
                  inside += i % 3 === 0 ? 0 : 1
                  most = Math.max(most, inside)
                  yield* Effect.yieldNow
                  yield* Effect.yieldNow
                  inside -= i % 3 === 0 ? 0 : 1
                }),
              ),
            ),
            { concurrency: 'unbounded' },
          )
          expect(most).toBe(n > 1 ? 1 : 0)
          expect(size()).toBe(0)
        }
      }),
    ))
})
