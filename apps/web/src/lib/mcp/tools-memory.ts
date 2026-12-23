import { Effect } from 'effect'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { suggestion } from '@spaces/db/schema'
import { readGuidanceLinePayload } from '@spaces/core/ai/guidance-line'
import type { GuidanceLineFor } from '@spaces/core/ai/guidance-line'
import {
  SuggestionInvalid,
  asFailure,
  proposeMemoryWith,
} from '@spaces/core/writes/suggestions/propose'
import type {
  ProposeMemoryInput,
  Suggestion,
  SuggestionFailure,
} from '@spaces/core/writes/suggestions/propose'
import { EntityNotFound } from '@spaces/core/writes/attributes/values'
import { McpToolRefused } from '@spaces/core/writes/read/record'
import type { McpToolQueryFailed } from '@spaces/core/writes/read/record'
import { resolveSpaceProgram } from './tools-read'

/**
 * `propose_memory`: an outside assistant offers a memory and never writes
 * one. The offer is a `guidance_line` suggestion proposed as the token, so
 * it waits in Review until a person accepts it, and the accept writes the
 * line through the memory writer, signed by that person, with the offer
 * (and so the token) on the line. A personal offer is its owner's alone.
 */

export type ProposeMemoryToolInput = {
  text: string
  /** `me`, `fund`, or a space by id or exact name. */
  for: string
  because: string
}

export type ProposedMemory = {
  offerId: string
  status: 'open'
  /** Who it is for, in the words the Review card uses. */
  for: string
  /** Who sees the offer in Review, in a sentence. */
  seenBy: string
  /** True when the same offer was already waiting and nothing was written. */
  alreadyOffered: boolean
  note: string
}

/** The answer, and whether the call wrote a new offer (for the call log). */
export type ProposeMemoryOutcome = {
  answer: ProposedMemory
  wrote: boolean
}

/** Who an offer is for, from the call's `for`: the owner, the fund, or a space. */
const placeOf = Effect.fn('memoryPlaceOf')(function* (
  ownerId: string,
  raw: string,
): Effect.fn.Return<
  ProposeMemoryInput['for'],
  McpToolRefused | McpToolQueryFailed
> {
  const wanted = raw.trim()
  if (wanted.toLowerCase() === 'me') return { kind: 'person', userId: ownerId }
  if (wanted.toLowerCase() === 'fund') return { kind: 'fund' }
  const found = yield* resolveSpaceProgram(wanted)
  return { kind: 'space', spaceId: found.id }
})

/** Who a memory is for, in the words the Review card uses. */
const whomWords = (whom: GuidanceLineFor): string =>
  whom.kind === 'fund'
    ? 'The fund'
    : whom.kind === 'space'
      ? whom.label
      : 'Only me'

const seenByOf = (whom: GuidanceLineFor): string =>
  whom.kind === 'person'
    ? 'Only you see it, in your own Review; no other member does.'
    : 'Every member sees it in Review, and any one of them can accept it.'

/**
 * The open offer of this sentence for this place, matched as the writer
 * matches a sentence it already keeps: trimmed, case ignored.
 */
const heldOffer = async (
  reader: Parameters<typeof proposeMemoryWith>[0],
  place: ProposeMemoryInput['for'],
  text: string,
): Promise<Suggestion | undefined> =>
  (
    await reader
      .select()
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'guidance_line'),
          eq(suggestion.status, 'open'),
          sql`${suggestion.payload} #>> '{for,kind}' = ${place.kind}`,
          place.kind === 'space'
            ? sql`${suggestion.payload} #>> '{for,spaceId}' = ${place.spaceId}`
            : place.kind === 'person'
              ? sql`${suggestion.payload} #>> '{for,userId}' = ${place.userId}`
              : undefined,
          sql`lower(btrim(${suggestion.payload} ->> 'text')) = lower(btrim(${text}))`,
        ),
      )
      .orderBy(desc(suggestion.createdAt))
      .limit(1)
  ).at(0)

/** A proposal refusal reads as its own sentence. */
const refusal = (
  failure: SuggestionFailure,
): SuggestionFailure | McpToolRefused =>
  failure instanceof SuggestionInvalid || failure instanceof EntityNotFound
    ? new McpToolRefused({ message: failure.message })
    : failure

export const proposeMemoryToolProgram = Effect.fn('proposeMemoryToolProgram')(
  function* (
    caller: { userId: string; tokenId: string },
    input: ProposeMemoryToolInput,
  ): Effect.fn.Return<
    ProposeMemoryOutcome,
    McpToolRefused | McpToolQueryFailed | SuggestionFailure
  > {
    const text = input.text.trim()
    const because = input.because.trim()
    const place = yield* placeOf(caller.userId, input.for)
    const { row, wrote } = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          // Two calls offering one sentence at one place queue here, so the
          // second finds the first's row instead of adding its own.
          const key = `memory-offer:${place.kind}:${
            place.kind === 'space'
              ? place.spaceId
              : place.kind === 'person'
                ? place.userId
                : ''
          }:${text.toLowerCase()}`
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
          const held = await heldOffer(tx, place, text)
          if (held !== undefined) return { row: held, wrote: false }
          const made = await proposeMemoryWith(tx, {
            text,
            for: place,
            rationale: because,
            proposedBy: { type: 'integration', id: caller.tokenId },
          })
          return { row: made, wrote: true }
        }),
      catch: asFailure,
    }).pipe(Effect.mapError(refusal))
    const offer = readGuidanceLinePayload(row.payload)
    if (offer === null)
      return yield* new McpToolRefused({ message: 'That offer does not read' })
    return {
      wrote,
      answer: {
        offerId: row.id,
        status: 'open',
        for: whomWords(offer.for),
        seenBy: seenByOf(offer.for),
        alreadyOffered: !wrote,
        note: wrote
          ? 'Offered. It waits in Review in Spaces; nothing is remembered until a person accepts it.'
          : 'The same offer already waits in Review; nothing new was written.',
      },
    }
  },
)
