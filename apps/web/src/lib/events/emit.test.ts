import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  domainEventOutbox,
  entity,
  integration,
  space,
} from '@spaces/db/schema'
import type { IntegrationConfig } from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { outboxJobId } from '@spaces/core/writes/events/dispatch'
import { sweepOutbox } from '@spaces/core/writes/events/outbox'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { enqueued } from '#/test/queue-stub'
import { birthDealProgram, dealFromDialog } from '#/lib/deals/birth'
import { webOutboxEnqueue } from '#/lib/enqueue-live'
import { insertSpaceTag } from '#/lib/spaces/tag'
import { drainEvents } from './emit'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * Web's writes record their domain events in the outbox, the drain sends
 * them through `webOutboxEnqueue` once they have committed, and the dispatcher
 * sends only what the row's auto-enrich scope covers: `createCompany` (`entity.created`), `createDeal` (the deal's
 * `entity.created` and its company's `deal.linked`) and a space tag
 * (`filed`).
 */

const QUEUE = 'plugin.apollo.autoEnrich'

/** Apollo's event job as the loader stores it, its config per test. */
const installApollo = (config: IntegrationConfig) =>
  db.insert(integration).values({
    capabilityId: 'apollo',
    version: '0.1.0',
    enabled: true,
    status: 'enabled',
    config,
    manifest: {
      manifestVersion: 1,
      id: 'apollo',
      version: '0.1.0',
      sdk: '^1.2',
      name: 'Apollo',
      description: 'Enrichment.',
      settings: {},
      jobs: {
        autoEnrich: {
          trigger: 'event',
          on: ['entity.created', 'filed', 'deal.linked'],
          uses: ['Read'],
        },
      },
    },
  })

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(integration).where(eq(integration.capabilityId, 'apollo'))
})

let n = 0
const domain = () => `emit-${Date.now()}-${++n}.example`

/** `createCompany`'s handler below `requireUser`. */
const createCompany = async (keys: { domain?: string }) => {
  const result = await resolveEntity({
    kind: 'company',
    name: `Emit ${++n}`,
    keys,
    source: { class: 'manual' },
    createdBy: FIXTURE_ACTOR.id,
  })
  await drainEvents()
  return result
}

/** `createDeal`'s handler below `requireUser`. */
const createDeal = (companyId: string) =>
  Effect.runPromise(
    birthDealProgram(
      dealFromDialog({ companyId, name: 'Seed round' }, FIXTURE_ACTOR.id),
    ),
  )

/** `tagIntoSpace`'s handler below `requireUser`. */
const tagIntoSpace = async (entityId: string, spaceId: string) => {
  await db.transaction((tx) =>
    insertSpaceTag(tx, {
      entityId,
      spaceId,
      confidence: null,
      createdBy: FIXTURE_ACTOR.id,
    }),
  )
  await drainEvents()
}

const aSpace = async (slug: string) => {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: slug, sourceClass: 'manual' })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('no space')
  await db.insert(space).values({ entityId: ent.id, slug, path: slug })
  return ent.id
}

const eventsSent = () => enqueued.filter((e) => e.name === QUEUE)

describe('createCompany', () => {
  it('a company on no deal and in no space is outside the deal scope: nothing runs', async () => {
    await installApollo({ autoEnrichScopes: ['deal'] })
    await createCompany({ domain: domain() })
    expect(eventsSent()).toEqual([])
  })

  it('a seeded or imported company emits nothing', async () => {
    await installApollo({ autoEnrichScopes: ['deal', 'space'] })
    const seeded = await resolveEntity({
      kind: 'company',
      name: 'Seeded',
      keys: { domain: domain() },
      source: { class: 'import' },
    })
    await drainEvents()
    expect(seeded.emit).toBeNull()
    expect(eventsSent()).toEqual([])
  })
})

describe('createDeal', () => {
  it.each([
    ['the default', {}],
    ['the deal scope', { autoEnrichScopes: ['deal'] }],
  ])(
    'with %s, the company joining the deal is enriched once',
    async (_, config) => {
      await installApollo(config)
      const company = await createCompany({ domain: domain() })
      const deal = await createDeal(company.entityId)
      expect(eventsSent().map((e) => e.data)).toEqual([
        {
          event: {
            name: 'deal.linked',
            entityId: company.entityId,
            kind: 'company',
            dealId: deal.id,
            occurredAt: expect.any(String),
          },
        },
      ])
    },
  )

  it('outside the deal scope, a new deal runs nothing', async () => {
    await installApollo({ autoEnrichScopes: ['space'] })
    const company = await createCompany({ domain: domain() })
    await createDeal(company.entityId)
    expect(eventsSent()).toEqual([])
  })

  it('an imported deal emits nothing', async () => {
    await installApollo({ autoEnrichScopes: ['deal'] })
    const company = await resolveEntity({
      kind: 'company',
      name: 'Imported Target',
      keys: { domain: domain() },
      source: { class: 'import' },
    })
    await Effect.runPromise(
      birthDealProgram({
        name: 'Imported round',
        companyId: company.entityId,
        actorId: FIXTURE_ACTOR.id,
        source: 'import',
      }),
    )
    expect(eventsSent()).toEqual([])
  })
})

describe('tagIntoSpace', () => {
  it('filing into a chosen space runs once; into another, or again, nothing', async () => {
    const chosen = await aSpace(`chosen_${++n}`)
    const other = await aSpace(`other_${n}`)
    await installApollo({
      autoEnrichScopes: ['space'],
      autoEnrichSpaces: [chosen],
    })
    const company = await createCompany({ domain: domain() })
    await tagIntoSpace(company.entityId, chosen)
    expect(eventsSent().map((e) => e.data)).toEqual([
      {
        event: {
          name: 'filed',
          entityId: company.entityId,
          kind: 'company',
          spaceId: chosen,
          occurredAt: expect.any(String),
        },
      },
    ])
    await tagIntoSpace(company.entityId, chosen)
    await tagIntoSpace(
      (await createCompany({ domain: domain() })).entityId,
      other,
    )
    expect(eventsSent()).toHaveLength(1)
  })

  it('with the deal scope only, a filing runs nothing', async () => {
    const sp = await aSpace(`deal_only_${++n}`)
    await installApollo({ autoEnrichScopes: ['deal'] })
    const company = await createCompany({ domain: domain() })
    await tagIntoSpace(company.entityId, sp)
    expect(eventsSent()).toEqual([])
  })
})

describe('the outbox', () => {
  /** The worker's minute sweep, run here through web's sender. */
  const sweep = () =>
    Effect.runPromise(
      sweepOutbox(new Date()).pipe(Effect.provide(webOutboxEnqueue)),
    )

  /** A filing committed with its `filed` in the outbox, and no drain after. */
  const fileWithoutDrain = async () => {
    const chosen = await aSpace(`swept_${++n}`)
    const company = await createCompany({ domain: domain() })
    await db.transaction((tx) =>
      insertSpaceTag(tx, {
        entityId: company.entityId,
        spaceId: chosen,
        confidence: null,
        createdBy: FIXTURE_ACTOR.id,
      }),
    )
    return { companyId: company.entityId, spaceId: chosen }
  }

  // Every space in scope, so each test's filing is heard.
  beforeEach(() => installApollo({ autoEnrichScopes: ['space'] }))

  const filedRows = async (spaceId: string) =>
    (await db.select().from(domainEventOutbox)).filter(
      (r) => r.event.name === 'filed' && r.event.spaceId === spaceId,
    )

  it('a committed write the process never drained is delivered by the sweep', async () => {
    const { companyId, spaceId } = await fileWithoutDrain()
    expect(eventsSent()).toEqual([])
    const owed = (await filedRows(spaceId)).at(0)
    expect(owed?.dispatchedAt).toBeNull()

    await sweep()
    expect(eventsSent().map((e) => e.data)).toEqual([
      {
        event: {
          name: 'filed',
          entityId: companyId,
          kind: 'company',
          spaceId,
          occurredAt: expect.any(String),
        },
      },
    ])
    const stamped = (await filedRows(spaceId)).at(0)
    expect(stamped?.dispatchedAt).toBeInstanceOf(Date)
  })

  it('drained twice, and delivered twice when the stamp was lost, it enqueues once', async () => {
    const { spaceId } = await fileWithoutDrain()
    await drainEvents()
    await drainEvents()
    expect(eventsSent()).toHaveLength(1)

    // The process died after the enqueue and before the stamp: the row is
    // owed again, and its second delivery carries the same job id.
    const row = (await filedRows(spaceId)).at(0)
    if (row === undefined) throw new Error('no outbox row')
    await db
      .update(domainEventOutbox)
      .set({ dispatchedAt: null })
      .where(eq(domainEventOutbox.id, row.id))
    await drainEvents()
    expect(eventsSent()).toHaveLength(1)
    expect(eventsSent()[0]?.options?.id).toBe(outboxJobId(row.id, QUEUE))
    const again = (await filedRows(spaceId)).at(0)
    expect(again?.dispatchedAt).toBeInstanceOf(Date)
  })

  it('the sweep prunes dispatched rows past seven days and keeps the rest', async () => {
    const { spaceId } = await fileWithoutDrain()
    await drainEvents()
    const row = (await filedRows(spaceId)).at(0)
    if (row === undefined) throw new Error('no outbox row')
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await db
      .update(domainEventOutbox)
      .set({ dispatchedAt: eightDaysAgo })
      .where(eq(domainEventOutbox.id, row.id))
    const kept = await fileWithoutDrain()
    await sweep()
    expect(await filedRows(spaceId)).toEqual([])
    expect(await filedRows(kept.spaceId)).toHaveLength(1)
  })
})
