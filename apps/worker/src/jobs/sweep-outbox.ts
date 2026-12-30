import { Clock, Effect } from 'effect'
import type { Layer } from 'effect'
import type { JobWithMetadata } from 'pg-boss'
import { OutboxEnqueue } from '@spaces/core/queue/enqueue'
import { QUEUES } from '@spaces/core/queue/names'
import { outboxHasWork, sweepOutbox } from '@spaces/core/writes/events/outbox'
import { send } from '#web/lib/queue'
import { emptyObject, scheduled } from '../job-data'
import type { JobDef } from '../run-job'

/**
 * events.sweep: every domain event a post-commit drain left behind — the
 * process died between the commit and the drain, or a send failed —
 * dispatched and stamped, then dispatched rows past their seven days
 * pruned. It never fails; the next minute is its retry.
 * - An idle minute leaves no `job_run` row: `sweepWhenOwed` asks first and
 *   runs the ledgered job only when there is a row to send, or, on the
 *   hour, one to prune.
 */
const sweepOutboxData = scheduled(emptyObject, {})

/** The sweep's sends, through the worker's sender, failures told apart. */
export const outboxEnqueue: Layer.Layer<OutboxEnqueue> =
  OutboxEnqueue.fromSender({
    send: (queue, data, options) => send(queue, data, options),
  })

export const sweepOutboxJob: JobDef<
  typeof sweepOutboxData.Type,
  OutboxEnqueue
> = {
  name: QUEUES.sweepOutbox,
  schema: sweepOutboxData,
  run: () =>
    Effect.gen(function* () {
      const now = new Date(yield* Clock.currentTimeMillis)
      const swept = yield* sweepOutbox(now)
      return `${String(swept.dispatched)} dispatched, ${String(swept.failed)} failed, ${String(swept.skipped)} skipped, ${String(swept.pruned)} pruned`
    }),
}

/**
 * The tick's handler: `ledgered` (the job through `runJob`) only when the
 * outbox has work. A failed check runs it, so a read error is still
 * recorded rather than hidden.
 */
export const sweepWhenOwed =
  (
    ledgered: (jobs: Array<JobWithMetadata<object>>) => Promise<void>,
    now: () => Date = () => new Date(),
  ) =>
  async (jobs: Array<JobWithMetadata<object>>): Promise<void> => {
    const owed = await Effect.runPromise(
      outboxHasWork(now()).pipe(Effect.catchCause(() => Effect.succeed(true))),
    )
    if (owed) await ledgered(jobs)
  }
