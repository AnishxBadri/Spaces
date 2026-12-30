import { eq, isNotNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { domainEventOutbox } from '@spaces/db/schema'
import { sweepWhenOwed } from './sweep-outbox'

/**
 * The minute tick opens a ledgered sweep only when the outbox has work: a
 * row still owed, or a dispatched one past its seven days. An idle minute
 * leaves no `job_run` row.
 */

const event = {
  name: 'entity.created',
  entityId: '00000000-0000-4000-8000-000000000001',
  kind: 'company',
  occurredAt: '2026-12-30T00:00:00.000Z',
} as const

/** On the hour, when the tick also asks about rows to prune. */
const ON_THE_HOUR = new Date('2026-12-30T10:00:00.000Z')
const PAST_THE_HOUR = new Date('2026-12-30T10:01:00.000Z')

const ticks = async (at: Date = PAST_THE_HOUR) => {
  let ran = 0
  await sweepWhenOwed(
    () => {
      ran++
      return Promise.resolve()
    },
    () => at,
  )([])
  return ran
}

beforeEach(async () => {
  await db.delete(domainEventOutbox).where(isNotNull(domainEventOutbox.id))
})

describe('the outbox tick', () => {
  it('runs no sweep on an empty outbox, nor on one whose rows are delivered and fresh', async () => {
    expect(await ticks()).toBe(0)
    await db
      .insert(domainEventOutbox)
      .values({ event, dispatchedAt: new Date() })
    expect(await ticks()).toBe(0)
  })

  it('runs the sweep for a row still owed', async () => {
    await db.insert(domainEventOutbox).values({ event })
    expect(await ticks()).toBe(1)
  })

  it('runs the sweep on the hour for a delivered row past its seven days', async () => {
    const row = (
      await db
        .insert(domainEventOutbox)
        .values({ event, dispatchedAt: new Date() })
        .returning({ id: domainEventOutbox.id })
    ).at(0)
    if (row === undefined) throw new Error('no row')
    await db
      .update(domainEventOutbox)
      .set({
        dispatchedAt: new Date(ON_THE_HOUR.getTime() - 8 * 24 * 60 * 60 * 1000),
      })
      .where(eq(domainEventOutbox.id, row.id))
    // The prune is asked about once an hour: its read has no index.
    expect(await ticks(PAST_THE_HOUR)).toBe(0)
    expect(await ticks(ON_THE_HOUR)).toBe(1)
  })
})
