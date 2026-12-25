import type { JobWithMetadata, PgBoss } from 'pg-boss'

type Batch = Array<JobWithMetadata<object>>

/** What a registration may add to one job per fetch, with its metadata. */
export type DrainOptions = {
  readonly localConcurrency?: number
  readonly pollingIntervalSeconds?: number
}

/**
 * Registers a queue's handler so a backlog drains at the pace of the work.
 * - pg-boss waits out its polling interval after every fetch. At one job per
 *   fetch, thirty jobs of twenty milliseconds each take a minute.
 * - Here the worker is told to fetch again as soon as its batch is settled.
 *   An empty fetch calls no handler, so an idle queue still polls at its
 *   interval and nothing spins.
 * - Order, concurrency and one-job-per-fetch are as they were: only the wait
 *   between two jobs that are both ready is gone.
 * - With `localConcurrency` above one, pg-boss answers the first worker's id
 *   and only that worker is hurried; the others keep the interval.
 */
export async function workDraining(
  boss: Pick<PgBoss, 'work' | 'notifyWorker'>,
  queue: string,
  handler: (jobs: Batch) => Promise<void>,
  options: DrainOptions = {},
): Promise<string> {
  // A holder: the id exists only once `work` answers, and the first fetch may
  // beat it.
  const worker: { id: string | null } = { id: null }
  // Named, and named again as the call's options type: that literal
  // `includeMetadata: true` is what types the handler's jobs.
  const fetch: DrainOptions & {
    readonly batchSize: 1
    readonly includeMetadata: true
  } = { batchSize: 1, includeMetadata: true, ...options }
  worker.id = await boss.work<object, void, typeof fetch>(
    queue,
    fetch,
    async (jobs) => {
      await handler(jobs)
      if (worker.id !== null) boss.notifyWorker(worker.id)
    },
  )
  return worker.id
}
