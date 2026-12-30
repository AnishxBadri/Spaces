import { Effect, Layer, Schema } from 'effect'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { startsChains } from './actor'
import {
  Decider,
  Reader,
  StepFailed,
  Writer,
  chain,
  readValue,
  step,
} from './step'
import type { Chain } from './step'

/**
 * The step's type is what holds its kind: a chain whose steps do not fit,
 * and a body that reaches past its kind's capability, do not compile. Each
 * `@ts-expect-error` below is itself the check: were the line to compile,
 * the directive would be unused and the typecheck would fail.
 */

const Name = Schema.Struct({ name: Schema.String })
const Count = Schema.Struct({ count: Schema.Number })
const Done = Schema.Struct({ ok: Schema.Boolean })

const read = step.fetch('read', { input: Name, output: Count }, (input) =>
  Effect.succeed({ count: input.name.length }),
)
const judge = step.decide('judge', { input: Count, output: Done }, (input) =>
  Effect.succeed({ ok: input.count > 2 }),
)
const write = step.act('write', { input: Done, output: Done }, (input) =>
  Effect.succeed(input),
)
/** Takes a name, so it cannot follow `read`, which answers a count. */
const rename = step.act('rename', { input: Name, output: Done }, () =>
  Effect.succeed({ ok: true }),
)

describe('a chain is typed step to step', () => {
  it('a chain whose steps fit takes the first input and answers the last output', () => {
    const fits = chain(read, judge, write)
    expectTypeOf(fits).toEqualTypeOf<
      Chain<{ readonly name: string }, { readonly ok: boolean }>
    >()
    expect(fits.steps.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'fetch:read',
      'decide:judge',
      'act:write',
    ])
  })

  it('a chain whose steps do not fit does not compile', () => {
    // @ts-expect-error — `rename` takes a name; `read` answers a count.
    const misfit = chain(read, rename, write)
    expect(misfit.steps).toHaveLength(3)
  })
})

describe("a step's kind fixes what its body may reach", () => {
  it('a fetch body may read and may not write', () => {
    const reads = step.fetch('reads', { input: Name, output: Count }, () =>
      Effect.gen(function* () {
        const reader = yield* Reader
        return { count: reader.member.id.length }
      }),
    )
    expect(reads.kind).toBe('fetch')
    const writes = step.fetch('writes', { input: Name, output: Count }, () =>
      // @ts-expect-error — the Writer is an act step's capability, not a fetch's.
      Effect.gen(function* () {
        const writer = yield* Writer
        return { count: writer.actor.id.length }
      }),
    )
    expect(writes.kind).toBe('fetch')
  })

  it('a decide body may not read, and an act body may not call a model', () => {
    const peeks = step.decide('peeks', { input: Name, output: Count }, () =>
      // @ts-expect-error — a decision reads nothing of its own; a fetch does.
      Effect.gen(function* () {
        const reader = yield* Reader
        return { count: reader.member.id.length }
      }),
    )
    const thinks = step.act('thinks', { input: Name, output: Count }, () =>
      // @ts-expect-error — an act step calls no model.
      Effect.gen(function* () {
        const decider = yield* Decider
        return { count: typeof decider.decide === 'function' ? 1 : 0 }
      }),
    )
    expect([peeks.kind, thinks.kind]).toEqual(['decide', 'act'])
  })
})

describe('a step is entered from what the run stored', () => {
  const member = { id: 'member-a' }
  const reader = Layer.succeed(
    Reader,
    Reader.of({
      member,
      context: () => Effect.fail(new StepFailed({ message: 'unused' })),
      sensitivity: () => Effect.succeed({ sensitivity: 'normal' }),
    }),
  )

  it('reads its input by its schema and answers its output as stored JSON', async () => {
    const first = chain(read).steps.at(0)
    if (first?.kind !== 'fetch') throw new Error('the chain lost its step')
    const out = await Effect.runPromise(
      first.enter({ name: 'Ampere' }).pipe(Effect.provide(reader)),
    )
    expect(out).toEqual({ count: 6 })
    expect(await Effect.runPromise(readValue(Count, out, 'read'))).toEqual({
      count: 6,
    })
  })

  it('a stored input that no longer reads fails the step, it is never guessed at', async () => {
    const first = chain(read).steps.at(0)
    if (first?.kind !== 'fetch') throw new Error('the chain lost its step')
    const failed = await Effect.runPromise(
      first
        .enter({ title: 'Ampere' })
        .pipe(Effect.provide(reader), Effect.flip),
    )
    expect(failed._tag).toBe('StepFailed')
  })
})

describe("a chain's write starts no chain", () => {
  it('reads the means off the actor', () => {
    expect(startsChains({ type: 'user', id: 'u' })).toBe(true)
    expect(
      startsChains({
        type: 'user',
        id: 'u',
        via: { chain: 'File a company', runId: 'r' },
      }),
    ).toBe(false)
  })
})
