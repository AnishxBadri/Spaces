import { readGuidanceLinePayload } from '@spaces/core/ai/guidance-line'
import type { Json } from '@spaces/core/json'

/**
 * The id and kind of the Review card that holds offered memory with no
 * record: not a uuid, so no record scope, link or bulk accept can take it.
 */
export const MEMORY_CARD = 'memory'

/**
 * What an offered memory's card says: who it is for and the sentence, then,
 * when it would replace one, the wording it replaces.
 * `Remember for the fund: "We never lead a round."` /
 * `Replaces "We lead only at seed."`. A personal offer is only ever shown
 * to its person, so it reads `for you`. Null for a payload that does not read.
 */
export function memoryOfferLines(payload: Json): Array<string> | null {
  const offer = readGuidanceLinePayload(payload)
  if (offer === null) return null
  const whom =
    offer.for.kind === 'fund'
      ? 'the fund'
      : offer.for.kind === 'space'
        ? offer.for.label
        : 'you'
  const first = `Remember for ${whom}: "${offer.text}"`
  return offer.replaces === undefined
    ? [first]
    : [first, `Replaces "${offer.replaces.text}"`]
}
