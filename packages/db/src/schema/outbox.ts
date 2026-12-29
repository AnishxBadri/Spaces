import { sql } from 'drizzle-orm'
import { index, jsonb, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'

/** What every domain event names: the record it is about, and when. */
type OutboxEventBase = {
  readonly entityId: string
  readonly kind: 'company' | 'person' | 'deal'
  readonly occurredAt: string
}

/**
 * A domain event as the outbox stores it: the sdk's `DomainEvent`, spelled
 * here because this package imports nothing inside the repo. Core proves the
 * two the same type, so a new event fails the compile until it lands here.
 */
export type OutboxEvent =
  | (OutboxEventBase & { readonly name: 'entity.created' })
  | (OutboxEventBase & { readonly name: 'filed'; readonly spaceId: string })
  | (OutboxEventBase & {
      readonly name: 'deal.linked'
      readonly kind: 'company' | 'person'
      readonly dealId: string
    })
  | (OutboxEventBase & {
      readonly name: 'identity.added'
      readonly kind: 'company' | 'person'
      readonly key: 'domain' | 'email'
      readonly value: string
    })
  | (OutboxEventBase & {
      readonly name: 'interaction.logged'
      readonly kind: 'company' | 'person'
      readonly interactionId: string
      readonly interactionKind: 'meeting' | 'call'
    })

/**
 * Domain events written in the transaction that made the change, dispatched
 * after commit and again by the worker's sweep until `dispatched_at` is
 * stamped. Delivery is at least once.
 * - The event's ids live inside `event`, so a merge or delete never touches
 *   a row: a dispatch resolves its record as it finds it.
 */
export const domainEventOutbox = pgTable(
  'domain_event_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    event: jsonb('event').$type<OutboxEvent>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  },
  // The sweep reads only what is still owed, oldest first.
  (t) => [
    index('domain_event_outbox_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.dispatchedAt} is null`),
  ],
)
