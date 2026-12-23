import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { readSpaceUntagPayload } from '@spaces/core/ai/space-untag'
import type { SuggestionKind } from '@spaces/core/writes/suggestions/propose'

/**
 * Where a space-wide question's answer stands in Review: the space it is
 * about and its group there. A space tag with an `origin` may now belong; a
 * removal (`space_untag`, which always has one) may no longer belong. Null
 * for every other card, which stands with its record. Pure, so the queue
 * and Today's counts read one rule.
 */
export type SpaceAnswerPlace = {
  spaceId: string
  group: 'may_now_belong' | 'may_no_longer_belong'
}

export function spaceAnswerOf(s: {
  kind: SuggestionKind
  payload: unknown
}): SpaceAnswerPlace | null {
  if (s.kind === 'space_tag') {
    const tag = readSpaceTagPayload(s.payload)
    return tag?.origin === undefined
      ? null
      : { spaceId: tag.spaceId, group: 'may_now_belong' }
  }
  if (s.kind === 'space_untag') {
    const removal = readSpaceUntagPayload(s.payload)
    return removal === null
      ? null
      : { spaceId: removal.spaceId, group: 'may_no_longer_belong' }
  }
  return null
}
