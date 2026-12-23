import { readSpaceTagPayload } from '@spaces/core/ai/space-tag'
import { readSpaceUntagPayload } from '@spaces/core/ai/space-untag'
import type { SuggestionKind } from '@spaces/core/writes/suggestions/propose'

/**
 * Where a space-wide question's answer stands in Review: the space it is
 * about, what asked, and its group there. A re-check's space tag may now
 * belong, its removal (`space_untag`, which always has one) may no longer
 * belong; an import's space tag is one of what that import proposed. Null
 * for every other card, which stands with its record. Pure, so the queue
 * and Today's counts read one rule.
 */
export type SpaceAnswerPlace = {
  spaceId: string
  /** One head per space and asker: a re-check, or one import batch. */
  asked: { kind: 'recheck' } | { kind: 'import'; batchId: string }
  group: 'may_now_belong' | 'may_no_longer_belong' | 'proposed'
}

export function spaceAnswerOf(s: {
  kind: SuggestionKind
  payload: unknown
}): SpaceAnswerPlace | null {
  if (s.kind === 'space_tag') {
    const tag = readSpaceTagPayload(s.payload)
    const origin = tag?.origin
    if (tag === null || origin === undefined) return null
    return origin.kind === 'import'
      ? {
          spaceId: tag.spaceId,
          asked: { kind: 'import', batchId: origin.batchId },
          group: 'proposed',
        }
      : {
          spaceId: tag.spaceId,
          asked: { kind: 'recheck' },
          group: 'may_now_belong',
        }
  }
  if (s.kind === 'space_untag') {
    const removal = readSpaceUntagPayload(s.payload)
    return removal === null
      ? null
      : {
          spaceId: removal.spaceId,
          asked: { kind: 'recheck' },
          group: 'may_no_longer_belong',
        }
  }
  return null
}
