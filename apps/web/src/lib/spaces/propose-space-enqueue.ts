import { Effect } from 'effect'
import { QUEUES } from '@spaces/core/queue/names'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import { enqueue } from '#/lib/queue'

/**
 * The one key every `space.propose` is sent under: a burst of placement
 * runs coalesces into one queued job, which reads the whole list.
 */
export const PROPOSE_SPACES_KEY = 'fits-nowhere'

/**
 * Send `space.propose` as `memberId`, after a placement run found a company
 * fits no space. Nothing is sent while no model is routed to the writing
 * lane, and a read that fails sends nothing rather than failing the run.
 * Answers whether a job was queued.
 */
export const enqueueProposeSpacesProgram = Effect.fn('enqueueProposeSpaces')(
  function* (memberId: string) {
    const routed = yield* isLaneRoutedProgram('synthesize', null)
    if (!routed.normal) return false
    const id = yield* Effect.tryPromise(() =>
      enqueue(
        QUEUES.proposeSpaces,
        { userId: memberId },
        { singletonKey: PROPOSE_SPACES_KEY },
      ),
    ).pipe(
      Effect.catch((failure) =>
        Effect.logWarning('space.propose: send failed', failure).pipe(
          Effect.as(null),
        ),
      ),
    )
    return id !== null
  },
)
