import { createHash } from 'node:crypto'
import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { integration } from '@spaces/db/schema'
import type { SourceClass } from '@spaces/db/schema'
import { decodeManifest } from '@spaces/sdk'
import type { DomainEvent } from '@spaces/sdk'
import { autoEnrichScopeOf, inScope } from '@spaces/core/plugins/auto-enrich'
import type {
  AutoEnrichScope,
  ScopeFacts,
} from '@spaces/core/plugins/auto-enrich'
import { workspace } from '@spaces/db/schema/workspace'
import {
  enrichActionFor,
  enrichmentSettingsOf,
  scopeFor,
} from '../../enrichment/settings'
import { Enqueue } from '../../queue/enqueue'
import { QUEUES, pluginQueueName } from '../../queue/names'
import type { EnqueueTarget, PluginQueueName } from '../../queue/names'
import type { DealParty } from '../attributes/values'
import { autoEnrichProgram } from '../enrichment/auto'
import { scopeFacts } from './scope-facts'

/**
 * The domain-event dispatcher: an event becomes one `plugin.<id>.<job>`
 * enqueue per subscribed event job, through the process's own `Enqueue`.
 * The outbox drain (`drainOutbox`) is its usual caller.
 * - Runnable means `enabled` and status `enabled`: one predicate skips a
 *   degraded, an operator-disabled and a breaker-tripped row alike.
 * - A row's auto-enrich scope (`scopeFor`: the workspace's enrichment
 *   settings, else the row's config) gates every event job
 *   it declares: an event about a record outside the scope enqueues nothing.
 * - One enqueue per subscribed queue per event, never one per job match.
 * - An enrichment source's event jobs are not sent: auto-enrich is the
 *   host's `enrichment.run`, queued behind its checks (`autoEnrichProgram`).
 * - A stored event's enqueues carry a job id made from the event's id and
 *   the queue (`outboxJobId`), so a second delivery enqueues nothing new.
 * - `value.changed` starts no auto-enrich, and the integration whose own job
 *   wrote the value does not hear it.
 * - Never fails: the write that emitted the event has already committed.
 */

/** Births that fan out into nothing: seeding and a spreadsheet. */
const SILENT_BIRTHS: ReadonlySet<SourceClass> = new Set(['seed', 'import'])

/**
 * The `entity.created` a committed birth emits, or null for a silent one.
 * Built by the write path that did the birth; dispatched by whoever owns
 * its commit.
 */
export const entityCreated = (
  entityId: string,
  kind: DomainEvent['kind'],
  sourceClass: SourceClass,
  at: Date = new Date(),
): DomainEvent | null =>
  SILENT_BIRTHS.has(sourceClass)
    ? null
    : {
        name: 'entity.created',
        entityId,
        kind,
        occurredAt: at.toISOString(),
      }

/** The `filed` a committed `entity_space` insert emits; null for a kind no event names. */
export const filed = (
  entityId: string,
  kind: string,
  spaceId: string,
  at: Date = new Date(),
): DomainEvent | null =>
  kind === 'company' || kind === 'person' || kind === 'deal'
    ? { name: 'filed', entityId, kind, spaceId, occurredAt: at.toISOString() }
    : null

/** The `deal.linked` a new deal party emits, or null for a silent write. */
export const dealLinked = (
  party: DealParty,
  sourceClass: SourceClass,
  at: Date = new Date(),
): DomainEvent | null =>
  SILENT_BIRTHS.has(sourceClass)
    ? null
    : {
        name: 'deal.linked',
        entityId: party.entityId,
        kind: party.kind,
        dealId: party.dealId,
        occurredAt: at.toISOString(),
      }

/** An integration row, as far as the dispatcher reads it. */
export type SubscriberRow = {
  readonly config: { readonly [k: string]: unknown }
  readonly manifest: unknown
}

/** One row's queues subscribed to `event`, with the scope that gates them. */
export type Subscription = {
  readonly scope: AutoEnrichScope
  readonly queues: ReadonlyArray<PluginQueueName>
}

/** Each row's queues subscribed to `event`; rows with none are left out. */
export const subscriptions = <TRow extends SubscriberRow>(
  event: DomainEvent,
  rows: ReadonlyArray<TRow>,
  scopeOf: (row: TRow) => AutoEnrichScope = (row) =>
    autoEnrichScopeOf(row.config),
): ReadonlyArray<Subscription> => {
  const out: Array<Subscription> = []
  for (const row of rows) {
    const parsed = decodeManifest(row.manifest)
    if (!parsed.success) continue
    const queues: Array<PluginQueueName> = []
    for (const [job, declared] of Object.entries(parsed.data.jobs)) {
      if (declared.trigger !== 'event') continue
      if (!(declared.on ?? []).includes(event.name)) continue
      queues.push(
        pluginQueueName(parsed.data.id, job, declared.interactive === true),
      )
    }
    if (queues.length > 0) out.push({ scope: scopeOf(row), queues })
  }
  return out
}

/** The subscribed queues whose row has `event` in scope, each named once. */
const queuesInScope = (
  event: DomainEvent,
  subs: ReadonlyArray<Subscription>,
  facts: ScopeFacts,
): ReadonlyArray<PluginQueueName> => {
  const queues = new Set<PluginQueueName>()
  for (const sub of subs)
    if (inScope(sub.scope, event, facts))
      for (const q of sub.queues) queues.add(q)
  return [...queues]
}

/** The queues to send `event` to: subscribed, and in the row's scope, each once. */
export const subscribedQueues = (
  event: DomainEvent,
  rows: ReadonlyArray<SubscriberRow>,
  facts: ScopeFacts,
): ReadonlyArray<PluginQueueName> =>
  queuesInScope(event, subscriptions(event, rows), facts)

/** The job's input: the event's own fields, built field by field. */
const eventData = (event: DomainEvent) => {
  const base = {
    entityId: event.entityId,
    kind: event.kind,
    occurredAt: event.occurredAt,
  }
  switch (event.name) {
    case 'entity.created':
      return { event: { name: event.name, ...base } }
    case 'filed':
      return { event: { name: event.name, ...base, spaceId: event.spaceId } }
    case 'deal.linked':
      return { event: { name: event.name, ...base, dealId: event.dealId } }
    case 'identity.added':
      return {
        event: {
          name: event.name,
          ...base,
          key: event.key,
          value: event.value,
        },
      }
    case 'interaction.logged':
      return {
        event: {
          name: event.name,
          ...base,
          interactionId: event.interactionId,
          interactionKind: event.interactionKind,
        },
      }
    case 'value.changed':
      return {
        event: {
          name: event.name,
          ...base,
          slug: event.slug,
          actor: event.actor,
        },
      }
  }
}

/** A source the host's enrichment run asks: an enrich action for a record kind. */
const isEnrichmentSource = (manifest: unknown) =>
  enrichActionFor(manifest, 'company') !== null ||
  enrichActionFor(manifest, 'person') !== null

/** The runnable integration rows. */
const runnableRows = Effect.tryPromise(() =>
  db
    .select({
      id: integration.id,
      config: integration.config,
      manifest: integration.manifest,
    })
    .from(integration)
    .where(
      and(eq(integration.enabled, true), eq(integration.status, 'enabled')),
    ),
)

/** The workspace's enrichment settings, which hold the scopes once moved. */
const enrichmentSettings = Effect.tryPromise(async () =>
  enrichmentSettingsOf(
    (
      await db.select({ settings: workspace.settings }).from(workspace).limit(1)
    ).at(0)?.settings ?? {},
  ),
)

/** How one event is dispatched. */
export type DispatchOptions = {
  /**
   * False when the write must not start auto-enrich: an import's filings,
   * which would otherwise queue one paid run per record. Plugin event jobs
   * still hear the event.
   */
  readonly autoEnrich?: boolean
  /**
   * The outbox row's id: each enqueue carries `outboxJobId(eventId, queue)`
   * as its job id, so a redelivery is refused by the queue.
   */
  readonly eventId?: string
  /** The integration whose own job made the change; its jobs are not sent. */
  readonly writer?: string
}

/**
 * The job id an outbox event's enqueue on `queue` carries: a name-based
 * uuid (RFC 4122 version 5 layout) over both, so the same pair always
 * answers the same id.
 */
export const outboxJobId = (eventId: string, queue: string): string => {
  const hex = createHash('sha1')
    .update(`${eventId}:${queue}`)
    .digest('hex')
    .slice(0, 32)
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

/**
 * The dispatch itself, failing when a read it needs, auto-enrich included,
 * or a send fails, so the drain leaves the row for the sweep. Answers the
 * queues it was sent to.
 */
export const dispatchStored = Effect.fn('dispatchStored')(function* (
  event: DomainEvent,
  options: DispatchOptions = {},
) {
  const settings = yield* enrichmentSettings
  const rows = yield* runnableRows
  const { eventId, writer } = options
  const keyed = (queue: EnqueueTarget) =>
    eventId === undefined ? undefined : { id: outboxJobId(eventId, queue) }
  const sent: Array<EnqueueTarget> = []
  const subs = subscriptions(
    event,
    rows.filter(
      (row) => !isEnrichmentSource(row.manifest) && row.id !== writer,
    ),
    (row) => scopeFor(settings, row.id, row.config),
  )
  if (subs.length > 0) {
    const facts = yield* scopeFacts(
      event,
      subs.map((s) => s.scope),
    )
    const queues = queuesInScope(event, subs, facts)
    const sender = yield* Enqueue
    const data = eventData(event)
    for (const queue of queues) yield* sender.enqueue(queue, data, keyed(queue))
    sent.push(...queues)
  }
  // A field changing is a rule's trigger, never a paid enrichment run.
  if (options.autoEnrich === false || event.name === 'value.changed')
    return sent
  const auto = yield* autoEnrichProgram(event, {
    settings,
    rows,
    ...(eventId === undefined
      ? {}
      : { jobId: outboxJobId(eventId, QUEUES.enrichmentRun) }),
  })
  if (auto.outcome === 'queued' || auto.outcome === 'parked')
    sent.push(QUEUES.enrichmentRun)
  return sent
})

/**
 * Dispatch one event; answers the queues it was sent to, `enrichment.run`
 * among them when auto-enrich queued or parked a run. A null event — an
 * attach, a silent birth — dispatches nothing and reads nothing.
 */
export const dispatchDomainEvent: (
  event: DomainEvent | null,
  options?: DispatchOptions,
) => Effect.Effect<ReadonlyArray<EnqueueTarget>, never, Enqueue> = Effect.fn(
  'dispatchDomainEvent',
)(
  function* (event: DomainEvent | null, options: DispatchOptions = {}) {
    if (event === null) return []
    return yield* dispatchStored(event, options)
  },
  Effect.catchCause((cause) =>
    Effect.logError('[events] dispatch failed', cause).pipe(
      Effect.as<ReadonlyArray<EnqueueTarget>>([]),
    ),
  ),
)
