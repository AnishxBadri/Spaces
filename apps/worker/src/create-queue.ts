import type { PgBoss } from 'pg-boss'
import { causeText } from './cause-text'

/**
 * The longest active-job expiry pg-boss takes: it refuses an
 * `expireInSeconds` of 24 hours or more, on create and on update alike.
 */
export const MAX_EXPIRE_SECONDS = 24 * 60 * 60 - 1

type QueueOptions = Parameters<PgBoss['createQueue']>[1]
type QueueUpdate = Parameters<PgBoss['updateQueue']>[1]

/**
 * Creates a queue and never rejects, so one refused queue never stops the
 * worker starting the rest. pg-boss answers a create for a queue that exists
 * with nothing (its insert does nothing on conflict), so whatever it throws is
 * a real refusal, an option it will not take or the database, and is logged
 * with the queue's name and pg-boss's own words.
 */
export const createQueue = (
  boss: Pick<PgBoss, 'createQueue'>,
  name: string,
  options?: QueueOptions,
): Promise<void> =>
  boss.createQueue(name, options).catch((error: unknown) => {
    console.error(`[worker] queue ${name} was not created: ${causeText(error)}`)
  })

/**
 * Updates a queue's options and never rejects, as `createQueue` does: pg-boss
 * runs the same option checks on an update, and a refusal is logged with the
 * queue's name and pg-boss's words while the worker goes on to the rest.
 */
export const updateQueue = (
  boss: Pick<PgBoss, 'updateQueue'>,
  name: string,
  options: QueueUpdate,
): Promise<void> =>
  boss.updateQueue(name, options).catch((error: unknown) => {
    console.error(`[worker] queue ${name} was not updated: ${causeText(error)}`)
  })
