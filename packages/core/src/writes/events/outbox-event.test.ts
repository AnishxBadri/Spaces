import { describe, expectTypeOf, it } from 'vitest'
import type { OutboxEvent } from '@spaces/db/schema'
import type { DomainEvent } from '@spaces/sdk'

describe('the outbox event', () => {
  // The db package spells the union itself because it imports nothing inside
  // the repo; this is what keeps its copy the sdk's. A checked type, so
  // `tsc` fails on a drift before the test runs.
  it('is the sdk domain event, exactly', () => {
    expectTypeOf<OutboxEvent>().toEqualTypeOf<DomainEvent>()
  })
})
