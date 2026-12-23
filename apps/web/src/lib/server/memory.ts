import { createServerFn } from '@tanstack/react-start'
import { Schema } from 'effect'
import { requireUser } from './shared'
import { input } from './input'

/**
 * Memory's four verbs by the signed-in member, over the memory writer. Any
 * member remembers, changes or forgets the fund's and a space's memory;
 * only its owner touches a personal one, which for anyone else is
 * `Not found`. A refusal rethrows as the writer's own sentence.
 */

const uuid = Schema.String.check(Schema.isUUID())

/** Bounded loosely: the writer refuses past its own limit in a sentence. */
const sentence = Schema.String.check(Schema.isMaxLength(4000))

const fund = Schema.Struct({ kind: Schema.Literal('fund') })
const inSpace = Schema.Struct({ kind: Schema.Literal('space'), spaceId: uuid })

/** What a write hands the screen: the live line and whether it was written. */
export type MemorySaved = { id: string; text: string; written: boolean }

/** The writer's sentence, or a plain one for anything else. */
const sentenceOf = (failure: unknown): string =>
  failure instanceof Error && failure.message !== ''
    ? failure.message
    : 'Could not change memory'

/**
 * Remember a sentence for the fund, a space or the member.
 * No surface calls it yet. @public
 */
export const rememberMemory = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        text: sentence,
        place: Schema.Union([
          fund,
          inSpace,
          Schema.Struct({ kind: Schema.Literal('mine') }),
        ]),
      }),
    ),
  )
  .handler(async ({ data }): Promise<MemorySaved> => {
    const u = await requireUser()
    const { rememberProgram } =
      await import('@spaces/core/writes/standing/memory')
    const { effectFn } = await import('./effect')
    const { line, written } = await effectFn(rememberProgram)(
      u.id,
      data.place,
      data.text,
    ).catch((err: unknown) => {
      throw new Error(sentenceOf(err))
    })
    return { id: line.id, text: line.text, written }
  })

/**
 * Change a live line: the new wording supersedes it, the old one ends.
 * No surface calls it yet. @public
 */
export const changeMemory = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid, text: sentence })))
  .handler(async ({ data }): Promise<MemorySaved> => {
    const u = await requireUser()
    const { changeMemoryProgram } =
      await import('@spaces/core/writes/standing/memory')
    const { effectFn } = await import('./effect')
    const { line, written } = await effectFn(changeMemoryProgram)(
      u.id,
      data.id,
      data.text,
    ).catch((err: unknown) => {
      throw new Error(sentenceOf(err))
    })
    return { id: line.id, text: line.text, written }
  })

/** End a live line. No surface calls it yet. @public */
export const forgetMemory = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { forgetMemoryProgram } =
      await import('@spaces/core/writes/standing/memory')
    const { effectFn } = await import('./effect')
    await effectFn(forgetMemoryProgram)(u.id, data.id).catch((err: unknown) => {
      throw new Error(sentenceOf(err))
    })
    return { ok: true }
  })

/**
 * Make one of the member's own lines the fund's or a space's.
 * No surface calls it yet. @public
 */
export const shareMemory = createServerFn({ method: 'POST' })
  .validator(
    input(Schema.Struct({ id: uuid, to: Schema.Union([fund, inSpace]) })),
  )
  .handler(async ({ data }): Promise<MemorySaved> => {
    const u = await requireUser()
    const { shareMemoryProgram } =
      await import('@spaces/core/writes/standing/memory')
    const { effectFn } = await import('./effect')
    const { line, written } = await effectFn(shareMemoryProgram)(
      u.id,
      data.id,
      data.to,
    ).catch((err: unknown) => {
      throw new Error(sentenceOf(err))
    })
    return { id: line.id, text: line.text, written }
  })

/**
 * What Ask remembered for the member, once its `Undo` runs out: a sentence
 * for them alone, or a change to one of their own. Any other memory named
 * as replaced is `Not found`.
 */
export const rememberForMe = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ sentence, replaces: Schema.NullOr(uuid) })))
  .handler(async ({ data }): Promise<MemorySaved> => {
    const u = await requireUser()
    const { rememberForMeProgram } = await import('../ask/remember')
    const { effectFn } = await import('./effect')
    const { line, written } = await effectFn(rememberForMeProgram)(u.id, {
      sentence: data.sentence,
      replaces: data.replaces,
    }).catch((err: unknown) => {
      throw new Error(sentenceOf(err))
    })
    return { id: line.id, text: line.text, written }
  })
