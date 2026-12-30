import { Effect } from 'effect'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { aiRun, suggestion } from '@spaces/db/schema'
import type { AiRunStep } from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { enqueue } from '#/lib/queue'
import { suggestionOfOutputRef, suggestionOutputRef } from './run'

/**
 * A decided card's half of an ask step: when a card a chain run waits on is
 * accepted or rejected, one `chain.resume` is sent for each such run. The
 * resume reads the decision back from the card.
 * - Keyed on the card, not on `suggestion.run_id`: an ask step may be handed
 *   a card another run, or no run, opened (a held proposal), and it still
 *   waits on that card.
 * - Called after the decision's commit, so the resume sees the card decided.
 * - Never fails: the decision stands either way. A send that does not land
 *   leaves the run waiting on a decided card, which `wakeDecidedWaitsProgram`
 *   (the `chain.wake` schedule) finds and sends again.
 * - Sends through `enqueue`, so a test that mocks the queue records it.
 */

/** The card a waiting run's last `waiting` step record waits on. */
export function waitedCardOf(steps: ReadonlyArray<AiRunStep>): string | null {
  let card: string | null = null
  for (const s of steps)
    if (s.chain_step?.outcome === 'waiting' && s.output_ref !== null)
      card = suggestionOfOutputRef(s.output_ref)
  return card
}

const quietly = <TValue>(fallback: TValue, run: () => Promise<TValue>) =>
  Effect.tryPromise(run).pipe(
    Effect.catch((failure) =>
      Effect.logWarning('chain wake: read failed', failure).pipe(
        Effect.as(fallback),
      ),
    ),
  )

const sendResume = (runId: string) =>
  Effect.promise(() =>
    enqueue(QUEUES.resumeChain, { runId }, { singletonKey: runId }),
  ).pipe(Effect.map((sent) => sent !== null))

/** One resume for every run waiting on any of `cards`; answers how many were sent. */
export const wakeRunsOnCardsProgram = Effect.fn('wakeRunsOnCards')(function* (
  cards: ReadonlyArray<string>,
) {
  let sent = 0
  for (const card of cards) {
    const marker = JSON.stringify([
      {
        output_ref: suggestionOutputRef(card),
        chain_step: { outcome: 'waiting' },
      },
    ])
    const runs = yield* quietly([], () =>
      db
        .select({ id: aiRun.id, steps: aiRun.steps })
        .from(aiRun)
        .where(
          and(
            eq(aiRun.status, 'waiting'),
            sql`${aiRun.steps} @> ${marker}::jsonb`,
          ),
        ),
    )
    for (const run of runs)
      if (waitedCardOf(run.steps) === card && (yield* sendResume(run.id)))
        sent += 1
  }
  return sent
})

/** A decided card: wakes the runs waiting on it. An open one (a partial accept) wakes none. */
export const chainCardDecidedProgram = Effect.fn('chainCardDecided')(
  function* (decided: { id: string; status: string }) {
    if (decided.status === 'open') return 0
    return yield* wakeRunsOnCardsProgram([decided.id])
  },
)

/**
 * Every waiting run whose card is already decided or deleted, resumed: the
 * recovery for a decision whose send did not land, and for a card deleted
 * with its record. Answers how many were sent.
 */
export const wakeDecidedWaitsProgram = Effect.fn('wakeDecidedWaits')(
  function* () {
    const runs = yield* quietly([], () =>
      db
        .select({ id: aiRun.id, steps: aiRun.steps })
        .from(aiRun)
        .where(eq(aiRun.status, 'waiting')),
    )
    const waits = runs.flatMap((r) => {
      const card = waitedCardOf(r.steps)
      return card === null ? [] : [{ runId: r.id, card }]
    })
    if (waits.length === 0) return 0
    // A card that is no longer there (its record was deleted) counts as
    // decided: the resume finds it gone and closes the run failed.
    const open = yield* Effect.tryPromise(() =>
      db
        .select({ id: suggestion.id })
        .from(suggestion)
        .where(
          and(
            inArray(
              suggestion.id,
              waits.map((w) => w.card),
            ),
            eq(suggestion.status, 'open'),
          ),
        ),
    ).pipe(
      Effect.map((rows) => new Set(rows.map((r) => r.id))),
      // Unread, every card counts as open: a missed tick, never a false wake.
      Effect.catch((failure) =>
        Effect.logWarning('chain wake: read failed', failure).pipe(
          Effect.as(new Set(waits.map((w) => w.card))),
        ),
      ),
    )
    let sent = 0
    for (const w of waits)
      if (!open.has(w.card) && (yield* sendResume(w.runId))) sent += 1
    return sent
  },
)
