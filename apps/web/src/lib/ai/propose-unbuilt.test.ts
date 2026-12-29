import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { suggestion } from '@spaces/db/schema'
import { UnsupportedSuggestionKind } from '@spaces/core/writes/suggestions/propose'
import { createSpaceRow } from '#/lib/server/shared'
import { acceptProgram, suggestionMessage } from './propose'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

/**
 * A change to the map is named before anything builds it: a proposed space
 * and a proposed split are stored, and accept refuses each by name and
 * leaves the card open.
 */

const me = FIXTURE_ACTOR.id
const decider = { type: 'user', id: me } as const

describe.each([
  ['space_propose', 'A suggested new space cannot be accepted yet'],
  ['space_split', 'A suggested split of a space cannot be accepted yet'],
] as const)('accepting a %s', (kind, message) => {
  it('is refused by name and stays open', async () => {
    const spaceId = await createSpaceRow(`Map ${kind}`, null, me)
    const row = (
      await db
        .insert(suggestion)
        .values({
          entityId: spaceId,
          kind,
          payload: {},
          proposedByType: 'system',
        })
        .returning({ id: suggestion.id })
    ).at(0)
    if (row === undefined) throw new Error('expected a suggestion row')

    const failure = await Effect.runPromise(
      Effect.flip(acceptProgram(row.id, decider)),
    )
    expect(failure).toBeInstanceOf(UnsupportedSuggestionKind)
    expect(failure).toMatchObject({ id: row.id, kind })
    expect(suggestionMessage(failure)).toBe(message)

    const after = await db
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(eq(suggestion.id, row.id))
    expect(after).toEqual([{ status: 'open' }])
  })
})
