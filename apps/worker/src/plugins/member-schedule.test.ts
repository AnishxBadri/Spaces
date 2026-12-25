import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { accountConnection, integration, user } from '@spaces/db/schema'
import { JobPermanent, decodeManifest } from '@spaces/sdk'
import type { JobError } from '@spaces/sdk'
import { truncateAndReseed } from '#web/test/reseed'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import type { JobClose } from '../run-job'
import type { JobInput, JobOutput } from './host'
import {
  memberConnectionsOf,
  memberCursorKey,
  memberCursorOf,
  pluginQueues,
  runMemberSchedule,
} from './queues'
import type { Invoke, PluginQueue } from './queues'

/**
 * A schedule run once per member's connection: a keyed recorder's key, or
 * a Gmail or Calendar account of that product only. The row's one cursor,
 * from before each member ran on their own, is the bound connection's first
 * cursor, and the close moves it under that member's key.
 */

const TEAMMATE = {
  id: 'member-schedule-teammate',
  name: 'Teammate',
  email: 'teammate@member-schedule.example',
}

/** A syncer's manifest as `manifest.json` carries it, read as the loader reads it. */
const manifest = (id: string, connection: object) => {
  const read = decodeManifest({
    manifestVersion: 1,
    id,
    version: '0.1.0',
    sdk: '^2.0',
    name: id,
    description: 'A syncer.',
    requires: { connection },
    settings: {},
    jobs: {
      sync: {
        trigger: 'schedule',
        schedule: '*/5 * * * *',
        uses: ['Secrets', 'Http', 'Content', 'Log'],
      },
    },
  })
  if (!read.success) throw read.error
  return read.data
}

/** The cursor a member's run was handed. */
const cursorIn = (input: JobInput) =>
  'cursor' in input ? input.cursor : undefined

describe('memberConnectionsOf', () => {
  it('runs a product’s plugin per member of that product, a keyed one per key, any other once', () => {
    expect(
      memberConnectionsOf(
        manifest('gmail', { provider: 'google', scopes: ['email'] }),
      ),
    ).toEqual({ provider: 'google', product: 'gmail' })
    expect(
      memberConnectionsOf(
        manifest('google-calendar', { provider: 'google', scopes: ['email'] }),
      ),
    ).toEqual({ provider: 'google', product: 'calendar' })
    expect(
      memberConnectionsOf(
        manifest('granola', { provider: 'granola', key: true }),
      ),
    ).toEqual({ provider: 'granola', product: null })
    // Not the plugin a product syncs through: the row's one connection.
    expect(
      memberConnectionsOf(
        manifest('someone-elses-mail', {
          provider: 'google',
          scopes: ['email'],
        }),
      ),
    ).toBeNull()
  })
})

describe('memberCursorOf', () => {
  const cursors = { sync: 'h-row', [memberCursorKey('sync', 'c-own')]: 'h-own' }

  it('resumes a member from their own key', () => {
    expect(memberCursorOf(cursors, 'sync', 'c-own', 'c-own')).toEqual({
      cursor: 'h-own',
      carried: false,
    })
  })

  it('carries the row’s cursor to the bound connection only, once', () => {
    expect(
      memberCursorOf({ sync: 'h-row' }, 'sync', 'c-bound', 'c-bound'),
    ).toEqual({ cursor: 'h-row', carried: true })
    expect(
      memberCursorOf({ sync: 'h-row' }, 'sync', 'c-other', 'c-bound'),
    ).toEqual({ cursor: null, carried: false })
    expect(memberCursorOf({}, 'sync', 'c-bound', 'c-bound')).toEqual({
      cursor: null,
      carried: false,
    })
  })
})

const HOUR = 60 * 60 * 1000

const connect = async (
  userId: string,
  product: string,
  createdAt: Date,
  status: 'active' | 'error' | 'revoked' = 'active',
  tag = '',
) => {
  const row = (
    await db
      .insert(accountConnection)
      .values({
        userId,
        provider: 'google',
        product,
        externalEmail: `${product}${tag}-${userId}@member-schedule.example`,
        tokensEnc: Buffer.from('never read'),
        scopes: ['openid', 'email'],
        status,
        createdAt,
      })
      .returning({ id: accountConnection.id })
  ).at(0)
  if (row === undefined) throw new Error('no connection')
  return row.id
}

type Call = {
  readonly connectionId: string | undefined
  readonly input: JobInput
}

/** An invoke that records each member's run and answers from `answer`. */
const recording = (
  answer: (
    connectionId: string | undefined,
  ) => Effect.Effect<JobOutput, JobError>,
) => {
  const calls: Array<Call> = []
  const invoke: Invoke = (_integrationId, _job, input, connectionId) => {
    calls.push({ connectionId, input })
    return answer(connectionId)
  }
  return { calls, invoke }
}

const close = (out: JobClose) => db.transaction((tx) => out.close(tx))

describe('runMemberSchedule', () => {
  let plan: PluginQueue
  let integrationId = ''
  let owner = ''
  let teammate = ''
  let ownerAt = new Date()
  let teammateAt = new Date()

  beforeEach(async () => {
    await truncateAndReseed()
    await db.insert(user).values(TEAMMATE)
    ownerAt = new Date(Date.now() - 3 * HOUR)
    teammateAt = new Date(Date.now() - HOUR)
    owner = await connect(FIXTURE_ACTOR.id, 'gmail', ownerAt)
    teammate = await connect(TEAMMATE.id, 'gmail', teammateAt)
    // Neither the teammate's calendar nor a lapsed mailbox is a Gmail run.
    await connect(TEAMMATE.id, 'calendar', teammateAt)
    await connect(TEAMMATE.id, 'gmail', teammateAt, 'error', '-lapsed')
    const row = (
      await db
        .insert(integration)
        .values({
          capabilityId: 'gmail',
          version: '0.1.0',
          enabled: true,
          connectionId: owner,
          // What the one-mailbox run left: the bound mailbox's history id.
          cursors: { sync: 'h-before' },
        })
        .returning({ id: integration.id })
    ).at(0)
    if (row === undefined) throw new Error('no integration')
    integrationId = row.id
    const found = pluginQueues(
      manifest('gmail', { provider: 'google', scopes: ['email'] }),
    ).at(0)
    if (found === undefined) throw new Error('no plan')
    plan = found
  })

  const cursors = async () =>
    (
      await db
        .select({ cursors: integration.cursors })
        .from(integration)
        .where(eq(integration.id, integrationId))
    ).at(0)?.cursors

  it('runs each member’s Gmail from their own connectedAt, the bound one from the cursor it had', async () => {
    const { calls, invoke } = recording((id) =>
      Effect.succeed({ nextCursor: `h-${id ?? 'row'}` }),
    )
    const out = await Effect.runPromise(
      runMemberSchedule(
        integrationId,
        plan,
        { provider: 'google', product: 'gmail' },
        invoke,
      ),
    )
    expect(calls).toEqual([
      {
        connectionId: owner,
        input: {
          cursor: 'h-before',
          connectedAt: ownerAt.toISOString(),
          connection: { settings: {} },
        },
      },
      {
        connectionId: teammate,
        input: {
          cursor: null,
          connectedAt: teammateAt.toISOString(),
          connection: { settings: {} },
        },
      },
    ])
    expect(out.summary).toBe('2 of 2 connections synced')
    await close(out)
    // The row's cursor moved under the owner's key: no second carry.
    expect(await cursors()).toEqual({
      [memberCursorKey('sync', owner)]: `h-${owner}`,
      [memberCursorKey('sync', teammate)]: `h-${teammate}`,
    })
    const synced = await db
      .select({ id: accountConnection.id, at: accountConnection.lastSyncAt })
      .from(accountConnection)
    expect(
      synced
        .filter((r) => r.at !== null)
        .map((r) => r.id)
        .sort(),
    ).toEqual([owner, teammate].sort())

    // The next run resumes each from their own key.
    const again = recording((id) =>
      Effect.succeed({ nextCursor: `h2-${id ?? ''}` }),
    )
    await Effect.runPromise(
      runMemberSchedule(
        integrationId,
        plan,
        { provider: 'google', product: 'gmail' },
        again.invoke,
      ),
    )
    expect(again.calls.map((c) => cursorIn(c.input))).toEqual([
      `h-${owner}`,
      `h-${teammate}`,
    ])
  })

  it('names a member whose grant is refused and still runs and advances the others', async () => {
    const { invoke } = recording((id) =>
      id === owner
        ? Effect.fail(
            new JobPermanent({
              reason: 'Google refused the Gmail connection: reconnect it',
            }),
          )
        : Effect.succeed({ nextCursor: 'h-teammate' }),
    )
    const out = await Effect.runPromise(
      runMemberSchedule(
        integrationId,
        plan,
        { provider: 'google', product: 'gmail' },
        invoke,
      ),
    )
    expect(out.summary).toBe(
      `1 of 2 connections synced; ${owner}: Google refused the Gmail connection: reconnect it`,
    )
    await close(out)
    // The refused member kept the cursor they had, still the row's.
    expect(await cursors()).toEqual({
      sync: 'h-before',
      [memberCursorKey('sync', teammate)]: 'h-teammate',
    })
  })
})
