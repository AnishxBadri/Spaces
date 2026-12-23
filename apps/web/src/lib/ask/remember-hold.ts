import type { HoldInput } from '#/lib/held-decisions'
import type { HeldDecision } from '#/lib/inbox/held'

/**
 * What a turn's `remember` event becomes on screen: a held decision with
 * `Undo`, written only when the hold runs out or the page goes. Pure, so the
 * thread and its test build one hold.
 */

/** The toast's words, before its `Undo`. */
const rememberedLabel = (replaces: string | null): string =>
  replaces === null
    ? 'Remembered for you'
    : 'Remembered for you, in place of an earlier one'

/** The hold's key: one memory per answer. */
export const rememberKey = (answerId: string | null, sentence: string) =>
  `remember:${answerId ?? sentence}`

export function rememberHold(
  memory: { sentence: string; replaces: string | null },
  commit: (decision: HeldDecision) => Promise<unknown>,
): HoldInput {
  const decision: HeldDecision = {
    verb: 'remember',
    sentence: memory.sentence,
    replaces: memory.replaces,
  }
  return {
    decision,
    commit: () => commit(decision),
    label: rememberedLabel(memory.replaces),
    // Nothing on screen reads memory back while the hold runs.
    invalidate: false,
  }
}
