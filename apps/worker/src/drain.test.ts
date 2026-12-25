import { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workDraining } from './drain'

/**
 * A backlog drains at the pace of its work, against a real pg-boss: the
 * polling interval is two seconds, and six ready jobs are handled well inside
 * the ten seconds one-job-per-poll would take.
 */

let boss: PgBoss

beforeAll(async () => {
  const connectionString = process.env.DATABASE_URL
  if (connectionString === undefined) throw new Error('DATABASE_URL is unset')
  boss = new PgBoss({
    connectionString,
    schema: 'pgboss',
    schedule: false,
    supervise: false,
  })
  boss.on('error', (error: Error) => console.error('[pg-boss]', error))
  await boss.start()
})

afterAll(async () => {
  await boss.stop({ graceful: false })
})

it('hands the next ready job over as soon as the last is settled', async () => {
  const queue = 'test.drain.backlog'
  await boss.createQueue(queue)
  for (let n = 0; n < 6; n++) await boss.send(queue, { n })

  const handledAt: Array<number> = []
  const all = new Promise<void>((resolve) => {
    void workDraining(boss, queue, async (jobs) => {
      // One job per fetch, as every queue here is registered.
      expect(jobs).toHaveLength(1)
      handledAt.push(Date.now())
      for (const job of jobs) await boss.complete(queue, job.id)
      if (handledAt.length === 6) resolve()
    })
  })
  await all

  const first = handledAt.at(0) ?? 0
  const last = handledAt.at(-1) ?? 0
  // Five waits of the two-second interval would be ten seconds.
  expect(last - first).toBeLessThan(4000)
}, 20_000)

it('leaves an idle queue to its polling interval', async () => {
  const queue = 'test.drain.idle'
  await boss.createQueue(queue)
  let calls = 0
  const id = await workDraining(boss, queue, () => {
    calls++
    return Promise.resolve()
  })
  await new Promise((r) => setTimeout(r, 1500))
  // No job, so no handler and nothing to hurry.
  expect(calls).toBe(0)
  await boss.offWork(queue, { id })
})
