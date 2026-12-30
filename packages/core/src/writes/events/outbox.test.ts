import { Effect, Layer, Schema } from 'effect'
import { eq, isNotNull, isNull, like, or, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  domainEventOutbox,
  entity,
  entitySpace,
  integration,
  space,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { workspace } from '@spaces/db/schema/workspace'
import { defineManifest, toManifestJson } from '@spaces/sdk'
import type { DomainEvent } from '@spaces/sdk'
import { jsonRecord, toJson } from '../../json'
import { EnqueueFailed, OutboxEnqueue } from '../../queue/enqueue'
import { setValues } from '../attributes/values'
import type { Actor } from '../attributes/values'
import { enrichmentRow } from '../enrichment/apply'
import { deleteEntityProgram } from '../entities/delete'
import { resolveEntity } from '../entities/resolve'
import { outboxJobId } from './dispatch'
import { MAX_ATTEMPTS, drainOutbox, sweepOutbox } from './outbox'
import { recordEvent, recordEvents } from './record'

/**
 * The outbox from the values write path to the plugin queues: `value.changed`
 * is recorded in the write's transaction for a person's write and another
 * plugin's, never a chain's own, and the writing plugin's own job never
 * hears it. The recording `OutboxEnqueue` refuses a job id it already
 * holds, as pg-boss's `(name, id)` key does.
 */

const sent: Array<{ queue: string; data: unknown; id: string | undefined }> = []
/** While set, every send fails, as an unreachable queue's does. */
const down = { on: false }
/** Records whose every send fails: a permanent failure, one row's own. */
const poisoned = new Set<string>()
const recordOf = (data: Record<string, unknown>): unknown => {
  const event = data['event']
  return typeof event === 'object' && event !== null && 'entityId' in event
    ? event.entityId
    : null
}
const recording = Layer.succeed(
  OutboxEnqueue,
  OutboxEnqueue.of({
    send: (queue, data, options) =>
      down.on || poisoned.has(String(recordOf(data)))
        ? Effect.fail(
            new EnqueueFailed({ queue, cause: new Error('queue unreachable') }),
          )
        : Effect.sync(() => {
            const id = options?.id
            if (
              id !== undefined &&
              sent.some((s) => s.queue === queue && s.id === id)
            )
              return null
            sent.push({ queue, data, id })
            return `job-${sent.length}`
          }),
  }),
)

const drain = () =>
  Effect.runPromise(drainOutbox().pipe(Effect.provide(recording)))
const sweep = () =>
  Effect.runPromise(sweepOutbox(new Date()).pipe(Effect.provide(recording)))

/** A plugin whose one event job hears `value.changed`, in every space. */
const rules = (id: string) =>
  toManifestJson(
    defineManifest({
      manifestVersion: 1,
      id,
      version: '0.1.0',
      sdk: '^2.0',
      name: id,
      description: 'Rules.',
      settings: Schema.Struct({}),
      jobs: {
        onChange: { trigger: 'event', on: ['value.changed'], uses: ['Read'] },
      },
    }),
  )

/**
 * A fresh row per test, under a name of its own: a row an earlier test's
 * writes name in `attribute_event` cannot be deleted.
 */
let installs = 0
const install = async (name: string) => {
  const id = `${name}-${String(++installs)}`
  const row = (
    await db
      .insert(integration)
      .values({
        capabilityId: id,
        version: '0.1.0',
        enabled: true,
        status: 'enabled',
        config: { autoEnrichScopes: ['space'] },
        manifest: jsonRecord(toJson(rules(id))),
      })
      .returning({ id: integration.id })
  ).at(0)
  if (!row) throw new Error('no integration row')
  return { rowId: row.id, queue: `plugin.${id}.onChange` }
}

let n = 0

beforeEach(async () => {
  sent.length = 0
  down.on = false
  poisoned.clear()
  // An earlier test's plugins stop hearing anything.
  await db
    .update(integration)
    .set({ enabled: false })
    .where(
      or(
        like(integration.capabilityId, 'rules-%'),
        like(integration.capabilityId, 'other-%'),
      ),
    )
  await db.delete(domainEventOutbox).where(isNotNull(domainEventOutbox.id))
  // The built-in Website out of every scope: these tests watch plugin queues.
  const settings = {
    enrichment: {
      scopes: { [(await enrichmentRow()).id]: { scopes: [], spaces: [] } },
    },
  }
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings })
    .onConflictDoUpdate({ target: workspace.id, set: { settings } })
})

const member = async () => {
  const row = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!row) throw new Error('the core seed has a fixture user')
  return row.id
}

/** A company filed in a space, so the space scope holds it. */
const aFiledCompany = async () => {
  const born = await resolveEntity({
    kind: 'company',
    name: `Outbox Co ${++n}`,
    keys: { domain: `outbox-${Date.now()}-${n}.example` },
    source: { class: 'manual' },
    createdBy: await member(),
  })
  const sp = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `s${n}`, sourceClass: 'manual' })
      .returning({ id: entity.id })
  ).at(0)
  if (!sp) throw new Error('no space')
  await db
    .insert(space)
    .values({ entityId: sp.id, slug: `s${n}`, path: `s${n}` })
  await db
    .insert(entitySpace)
    .values({ entityId: born.entityId, spaceId: sp.id })
  // A birth owes its `entity.created` and nothing else; it goes out here,
  // so the tests below watch only what their own writes record.
  expect(
    (await db.select().from(domainEventOutbox))
      .filter((r) => r.dispatchedAt === null)
      .map((r) => r.event),
  ).toEqual([
    expect.objectContaining({
      name: 'entity.created',
      entityId: born.entityId,
    }),
  ])
  await drain()
  sent.length = 0
  return born.entityId
}

const describe_ = (entityId: string, actor: Actor) =>
  setValues({
    entityId,
    patch: { description: `Changed ${++n}` },
    actor,
  })

const changedRows = async () =>
  (await db.select().from(domainEventOutbox)).filter(
    (r) => r.event.name === 'value.changed',
  )

describe('value.changed', () => {
  it('a person’s write records it in the outbox, and the drain sends it once', async () => {
    const { queue } = await install('rules')
    const company = await aFiledCompany()
    await describe_(company, { type: 'user', id: await member() })

    const rows = await changedRows()
    expect(rows.map((r) => r.event)).toEqual([
      {
        name: 'value.changed',
        entityId: company,
        kind: 'company',
        slug: 'description',
        actor: 'user',
        occurredAt: expect.any(String),
      },
    ])
    expect(sent).toEqual([])

    await drain()
    expect(sent).toEqual([
      {
        queue,
        data: { event: rows.at(0)?.event },
        id: outboxJobId(rows.at(0)?.id ?? '', queue),
      },
    ])
  })

  it('a chain’s write records none', async () => {
    await install('rules')
    const company = await aFiledCompany()
    await describe_(company, {
      type: 'user',
      id: await member(),
      via: { chain: 'filing', runId: '00000000-0000-4000-8000-000000000009' },
    })
    expect(await changedRows()).toEqual([])
    await drain()
    expect(sent).toEqual([])
  })

  it('a plugin’s own write never reaches its own job; another plugin hears it', async () => {
    const own = await install('rules')
    const other = await install('other')
    const company = await aFiledCompany()
    await describe_(company, { type: 'integration', id: own.rowId })

    const rows = await changedRows()
    expect(rows.map((r) => r.event)).toMatchObject([
      { name: 'value.changed', slug: 'description', actor: 'integration' },
    ])
    await drain()
    expect(sent.map((s) => s.queue)).toEqual([other.queue])
  })

  it('a system write and an import record none', async () => {
    await install('rules')
    const company = await aFiledCompany()
    await describe_(company, { type: 'system' })
    await setValues({
      entityId: company,
      patch: { description: 'Imported' },
      actor: { type: 'user', id: await member() },
      source: 'import',
    })
    expect(await changedRows()).toEqual([])
  })
})

describe('the drain', () => {
  it('skipped after the commit, the sweep delivers the event and stamps it', async () => {
    const { queue } = await install('rules')
    const company = await aFiledCompany()
    await describe_(company, { type: 'user', id: await member() })
    expect(sent).toEqual([])

    const swept = await sweep()
    expect(swept).toMatchObject({ dispatched: 1, failed: 0 })
    expect(sent.map((s) => s.queue)).toEqual([queue])
    const row = (await changedRows()).at(0)
    expect(row?.dispatchedAt).toBeInstanceOf(Date)
  })

  it('drained twice, or delivered again after a lost stamp, it enqueues once', async () => {
    await install('rules')
    const company = await aFiledCompany()
    await describe_(company, { type: 'user', id: await member() })
    await drain()
    await drain()
    expect(sent).toHaveLength(1)

    const row = (await changedRows()).at(0)
    if (row === undefined) throw new Error('no outbox row')
    await db
      .update(domainEventOutbox)
      .set({ dispatchedAt: null })
      .where(eq(domainEventOutbox.id, row.id))
    expect(await drain()).toEqual({ dispatched: 1, failed: 0, skipped: 0 })
    expect(sent).toHaveLength(1)
  })
})

describe('a birth', () => {
  it.each([
    ['a person', { class: 'manual' } as const],
    ['a plugin', 'integration' as const],
  ])(
    'by %s, with a domain, records its entity.created and nothing else',
    async (_, by) => {
      const source =
        by === 'integration'
          ? {
              class: 'integration' as const,
              ref: (await install('rules')).rowId,
            }
          : by
      const born = await resolveEntity({
        kind: 'company',
        name: `Born Co ${++n}`,
        keys: { domain: `born-${Date.now()}-${n}.example` },
        source,
        // A person's birth names them, so the birth writes as that person.
        ...(by === 'integration' ? {} : { createdBy: await member() }),
      })
      expect(
        (await db.select().from(domainEventOutbox)).map((r) => r.event),
      ).toEqual([
        {
          name: 'entity.created',
          entityId: born.entityId,
          kind: 'company',
          occurredAt: expect.any(String),
        },
      ])
    },
  )
})

describe('a send that fails', () => {
  it('leaves the row owed, and a later sweep delivers it', async () => {
    const { queue } = await install('rules')
    const company = await aFiledCompany()
    await describe_(company, { type: 'user', id: await member() })

    down.on = true
    expect(await drain()).toEqual({ dispatched: 0, failed: 1, skipped: 0 })
    expect((await changedRows()).at(0)?.dispatchedAt).toBeNull()

    down.on = false
    expect(await sweep()).toMatchObject({ dispatched: 1, failed: 0 })
    expect(sent.map((s) => s.queue)).toEqual([queue])
    expect((await changedRows()).at(0)?.dispatchedAt).toBeInstanceOf(Date)
  })
})

describe('one transaction’s events', () => {
  it('go out in the order they were written', async () => {
    const { queue } = await install('rules')
    const company = await aFiledCompany()
    const slugs = Array.from({ length: 12 }, (_, i) => `field_${String(i)}`)
    const event = (slug: string): DomainEvent => ({
      name: 'value.changed',
      entityId: company,
      kind: 'company',
      slug,
      actor: 'user',
      occurredAt: new Date().toISOString(),
    })
    await db.transaction(async (tx) => {
      // Six one at a time, then six in one insert.
      for (const slug of slugs.slice(0, 6)) await recordEvent(tx, event(slug))
      await recordEvents(tx, slugs.slice(6).map(event))
    })
    await drain()
    expect(sent.every((s) => s.queue === queue)).toBe(true)
    expect(
      sent.map((s) => {
        const data = s.data
        return typeof data === 'object' &&
          data !== null &&
          'event' in data &&
          typeof data.event === 'object' &&
          data.event !== null &&
          'slug' in data.event
          ? data.event.slug
          : null
      }),
    ).toEqual(slugs)
  })
})

describe('a row that cannot be delivered', () => {
  it('whose record was deleted before the drain ends stamped, sending nothing', async () => {
    // The Website in every scope again, so auto-enrich reaches the record.
    await db.update(workspace).set({ settings: {} }).where(eq(workspace.id, 1))
    const company = await aFiledCompany()
    await db.transaction((tx) =>
      recordEvent(tx, {
        name: 'entity.created',
        entityId: company,
        kind: 'company',
        occurredAt: new Date().toISOString(),
      }),
    )
    const deleted = await Effect.runPromise(deleteEntityProgram(company))
    expect(deleted).toEqual({ deleted: true })

    expect(await drain()).toEqual({ dispatched: 0, failed: 0, skipped: 1 })
    expect(sent).toEqual([])
    const rows = await db.select().from(domainEventOutbox)
    expect(rows.every((r) => r.dispatchedAt instanceof Date)).toBe(true)
  })

  it('that keeps failing goes behind the rest, and is given up only past its attempts and a day old', async () => {
    const { queue } = await install('rules')
    const bad = await aFiledCompany()
    const good = await aFiledCompany()
    poisoned.add(bad)
    await describe_(bad, { type: 'user', id: await member() })
    await describe_(good, { type: 'user', id: await member() })
    const owedFor = async (id: string) =>
      (await changedRows()).find((r) => r.event.entityId === id)

    // One row a drain: the failing row is first, then never ahead again.
    const one = () =>
      Effect.runPromise(drainOutbox(1).pipe(Effect.provide(recording)))
    expect(await one()).toEqual({ dispatched: 0, failed: 1, skipped: 0 })
    expect(await one()).toEqual({ dispatched: 1, failed: 0, skipped: 0 })
    expect(sent.map((s) => s.queue)).toEqual([queue])
    expect((await owedFor(good))?.dispatchedAt).toBeInstanceOf(Date)

    // A fresh row outlives its attempts: an outage of a few drains is not a
    // reason to give an event up.
    for (let i = 1; i < MAX_ATTEMPTS + 2; i++)
      expect(await drain()).toMatchObject({ failed: 1 })
    expect((await owedFor(bad))?.dispatchedAt).toBeNull()

    // A day old and past its attempts, it is given up.
    await db
      .update(domainEventOutbox)
      .set({ createdAt: sql`now() - interval '25 hours'` })
      .where(isNull(domainEventOutbox.dispatchedAt))
    expect(await drain()).toEqual({ dispatched: 0, failed: 0, skipped: 1 })
    expect((await owedFor(bad))?.dispatchedAt).toBeInstanceOf(Date)
    expect(await drain()).toEqual({ dispatched: 0, failed: 0, skipped: 0 })
  })
})
