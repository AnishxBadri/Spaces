import { Effect } from 'effect'
import {
  Blocked,
  deleteEntityProgram,
} from '@spaces/core/writes/entities/delete'

/**
 * Deleting a term: the term row, its entity and its definition's lines go
 * through the one delete executor, so what dies with a term is ENTITY_REFS'
 * answer. Outside the server-fn modules so a test can call it without a
 * request.
 */

/**
 * Why the term stays, in the reader's words. No registry `block` can name a
 * term (terms are never merged, and `term.space` refuses a space's
 * delete, not a term's), so every refusal gets the general line; a block
 * that can refuse a term gets its own line here, keyed on `Blocked.key`. The
 * registry's `reason` is written for developers and never reaches the screen.
 */
function termBlockedLine(_refusal: Blocked): string {
  return "Something still uses this term, so it can't be deleted."
}

/** The sentence the client is shown for a failed delete. */
export function termDeleteMessage(failure: unknown): string {
  if (failure instanceof Blocked) return termBlockedLine(failure)
  return 'Could not delete this term'
}

/** Delete one term; `{ deleted: false }` means it was already gone. */
export const deleteTermProgram = Effect.fn('deleteTermProgram')(function* (
  id: string,
) {
  // A refusal carries no cause, so `logFailure` passes it by; the registry's
  // reason is kept here, for whoever reads the log, since the reader is shown
  // `termBlockedLine` instead.
  return yield* deleteEntityProgram(id).pipe(
    Effect.tapError((failure) =>
      failure instanceof Blocked
        ? Effect.logInfo(
            `[Blocked] term ${id} delete refused by ${failure.key}: ${failure.reason}`,
          )
        : Effect.void,
    ),
  )
})
