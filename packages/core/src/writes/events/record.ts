import { sql } from 'drizzle-orm'
import { domainEventOutbox } from '@spaces/db/schema'
import type { OutboxDelivery } from '@spaces/db/schema'
import type { DomainEvent } from '@spaces/sdk'
import type { Tx } from '../attributes/values'

/**
 * The outbox's write half, in the transaction that made the change: every
 * write path that owes an event records it here, and the drain
 * (`drainOutbox`) dispatches it after the commit. Its own module so a write
 * path imports no dispatcher.
 */

/**
 * Write `events` to the outbox inside `tx`; a null (an attach, a silent
 * birth) writes nothing. Answers the rows' ids.
 */
export async function recordEvents(
  tx: Tx,
  events: ReadonlyArray<DomainEvent | null>,
  delivery?: OutboxDelivery,
): Promise<Array<string>> {
  const owed = events.flatMap((event) => (event === null ? [] : [event]))
  // Stamped by the clock, not the transaction's `now()`, and a microsecond
  // apart within one insert: the drain sends in `created_at` order, so the
  // rows of one transaction go out in the order they were written.
  const rows = owed.map((event, i) => ({
    event: delivery === undefined ? event : { ...event, delivery },
    createdAt: sql`clock_timestamp() + (${i}::int * interval '1 microsecond')`,
  }))
  if (rows.length === 0) return []
  const written = await tx
    .insert(domainEventOutbox)
    .values(rows)
    .returning({ id: domainEventOutbox.id })
  return written.map((r) => r.id)
}

/** `recordEvents` for one event. */
export const recordEvent = (
  tx: Tx,
  event: DomainEvent | null,
  delivery?: OutboxDelivery,
): Promise<Array<string>> => recordEvents(tx, [event], delivery)
