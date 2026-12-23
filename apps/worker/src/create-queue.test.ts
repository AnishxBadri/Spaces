import { PgBoss } from 'pg-boss'
import { afterEach, expect, it, vi } from 'vitest'
import { createQueue, updateQueue } from './create-queue'

/**
 * pg-boss checks a queue's options before any SQL, so a boss that is never
 * started gives its real refusal without a database.
 */

afterEach(() => {
  vi.restoreAllMocks()
})

it('logs a create refused for its expiry, with the queue and pg-boss’s words', async () => {
  const logged: Array<string> = []
  vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
    logged.push(args.map(String).join(' '))
  })
  const boss = new PgBoss({
    connectionString: 'postgresql://never-connected/none',
    schema: 'pgboss',
  })

  await expect(
    createQueue(boss, 'plugin.slow.sync', { expireInSeconds: 24 * 60 * 60 }),
  ).resolves.toBeUndefined()

  expect(logged).toEqual([
    '[worker] queue plugin.slow.sync was not created: configuration assert: expiration cannot exceed 24 hours',
  ])
})

it('logs an update refused for its expiry, with the queue and pg-boss’s words', async () => {
  const logged: Array<string> = []
  vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
    logged.push(args.map(String).join(' '))
  })
  const boss = new PgBoss({
    connectionString: 'postgresql://never-connected/none',
    schema: 'pgboss',
  })

  await expect(
    updateQueue(boss, 'plugin.slow.sync', { expireInSeconds: 24 * 60 * 60 }),
  ).resolves.toBeUndefined()

  expect(logged).toEqual([
    '[worker] queue plugin.slow.sync was not updated: configuration assert: expiration cannot exceed 24 hours',
  ])
})
