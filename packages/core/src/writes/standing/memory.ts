import { Effect, Schema } from 'effect'
import { db } from '@spaces/db'
import {
  MemoryInvalid,
  MemoryNotFound,
  MemoryRefused,
  changeMemoryInTx,
  forgetMemoryInTx,
  rememberInTx,
  shareMemoryInTx,
} from './write'
import type {
  MemoryFailure,
  MemoryLine,
  MemoryPlace,
  MemoryWrite,
} from './write'

/**
 * The four memory verbs, each in its own transaction, by the acting member.
 * Any member remembers, changes or forgets the fund's and a space's memory;
 * only its owner touches a personal line, which for anyone else is
 * `Not found`. The accept path calls the `InTx` halves in `./write` inside
 * its own transaction instead.
 */

export class MemoryWriteFailed extends Schema.TaggedError<MemoryWriteFailed>()(
  'MemoryWriteFailed',
  { cause: Schema.Defect() },
) {
  override message = 'Could not change memory'
}

export type MemoryProgramFailure = MemoryFailure | MemoryWriteFailed

/** A writer refusal passes through with its sentence; anything else failed. */
const asMemoryFailure = (cause: unknown): MemoryProgramFailure =>
  cause instanceof MemoryInvalid ||
  cause instanceof MemoryNotFound ||
  cause instanceof MemoryRefused
    ? cause
    : new MemoryWriteFailed({ cause })

const inTx = <T>(run: Parameters<typeof db.transaction<T>>[0]) =>
  Effect.tryPromise({
    try: () => db.transaction(run),
    catch: asMemoryFailure,
  })

export const rememberProgram = Effect.fn('rememberProgram')(function* (
  actorId: string,
  place: MemoryPlace,
  text: string,
): Effect.fn.Return<MemoryWrite, MemoryProgramFailure> {
  return yield* inTx((tx) => rememberInTx(tx, actorId, place, text))
})

export const changeMemoryProgram = Effect.fn('changeMemoryProgram')(function* (
  actorId: string,
  lineId: string,
  text: string,
): Effect.fn.Return<MemoryWrite, MemoryProgramFailure> {
  return yield* inTx((tx) => changeMemoryInTx(tx, actorId, lineId, text))
})

export const forgetMemoryProgram = Effect.fn('forgetMemoryProgram')(function* (
  actorId: string,
  lineId: string,
): Effect.fn.Return<MemoryLine, MemoryProgramFailure> {
  return yield* inTx((tx) => forgetMemoryInTx(tx, actorId, lineId))
})

export const shareMemoryProgram = Effect.fn('shareMemoryProgram')(function* (
  actorId: string,
  lineId: string,
  to: { kind: 'fund' } | { kind: 'space'; spaceId: string },
): Effect.fn.Return<MemoryWrite, MemoryProgramFailure> {
  return yield* inTx((tx) => shareMemoryInTx(tx, actorId, lineId, to))
})
