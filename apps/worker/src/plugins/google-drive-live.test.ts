import { randomUUID } from 'node:crypto'
import { Context, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect'
import { isNotNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { integration } from '@spaces/db/schema'
import { Enqueue } from '@spaces/core/queue/enqueue'
import { Http, Secrets } from '@spaces/sdk'
import { DRIVE_API } from '@spaces/sdk/testing'
import { pluginsRootWith } from './fakes/enrichers'
import { cassetteProviders } from './fakes/registry'
import { grantLayer } from './grant'
import { makePluginHost } from './host'
import type { PluginHost } from './host'
import { reconcilePlugins } from './loader'
import { storageSourceFor } from './storage-source'

/**
 * Google Drive under `SPACES_FAKE_PROVIDERS=1`: the real bundle, loaded as
 * boot loads it, with no connection on its row — the stand-in hands it the
 * fake Drive API as its transport and a fake access token — and its storage
 * source reading the seeded data room. Off, the same row degrades with
 * "missing connection" and Secrets has no token to give.
 */

const NoEnqueue = Layer.succeed(
  Enqueue,
  Enqueue.of({ enqueue: () => Effect.succeed(null) }),
)

const hosts: Array<PluginHost> = []

beforeEach(async () => {
  await db
    .update(integration)
    .set({ enabled: false })
    .where(isNotNull(integration.id))
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await Effect.runPromise(host.releaseAll())
})

const insertRow = async () => {
  const row = (
    await db
      .insert(integration)
      .values({
        capabilityId: 'google-drive',
        version: '0.1.0',
        enabled: true,
        config: {},
      })
      .returning()
  ).at(0)
  if (!row) throw new Error('no row')
  return row
}

describe('google-drive with the fakes on', () => {
  it('loads with no connection and reads the seeded data room', async () => {
    const root = pluginsRootWith('google-drive', ['google-drive'])
    const row = await insertRow()
    const fakes = cassetteProviders()
    const { loaded, verdicts } = await Effect.runPromise(
      reconcilePlugins({ pluginsRoot: root, only: 'google-drive', fakes }),
    )
    expect(verdicts.map((v) => [v.id, v.status, v.reason])).toEqual([
      ['google-drive', 'enabled', null],
    ])
    const host = makePluginHost({ enqueue: NoEnqueue, fakes })
    hosts.push(host)
    await Effect.runPromise(host.wire(loaded))
    // Any connection id: the stand-in's token answers whatever Secrets is bound to.
    const listed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { source } = yield* storageSourceFor(
            host,
            { integrationId: row.id, connectionId: randomUUID() },
            { fakes },
          )
          const room = yield* source.getFolder('dataroom')
          const page = yield* source.listFolder('dataroom')
          return {
            path: [...room.parents.map((p) => p.name), room.name].join('/'),
            names: page.entries.map((e) => e.name),
          }
        }),
      ),
    )
    expect(listed.path).toBe('My Drive/Acme Data Room')
    expect(listed.names).toContain('02 Finance')
    // Every request went to the fake, with the fake's token.
    const api = fakes.api('google-drive')
    expect(api?.requests.length).toBeGreaterThan(0)
    expect(api?.requests.every((r) => r.url.startsWith(DRIVE_API))).toBe(true)
  })

  it('the grant hands the fake access token; off, there is none', async () => {
    const boundRow = {
      id: randomUUID(),
      capabilityId: 'google-drive',
      config: {},
      credentialId: null,
      connectionId: null,
    }
    const secretsOf = async (
      fakes: ReturnType<typeof cassetteProviders> | null,
    ) => {
      const context = await Effect.runPromise(
        Effect.scoped(
          Layer.build(
            grantLayer(boundRow, ['Http', 'Secrets'], {
              settings: Schema.Struct({}),
              enqueue: NoEnqueue,
              fakes,
            }),
          ),
        ),
      )
      return {
        secrets: Option.getOrThrow(Context.getOption(context, Secrets)),
        http: Option.getOrThrow(Context.getOption(context, Http)),
      }
    }
    const fakes = cassetteProviders()
    const on = await secretsOf(fakes)
    const token = await Effect.runPromise(on.secrets.accessToken())
    expect(Redacted.value(token)).toBe(fakes.api('google-drive')?.accessToken)
    const list = await Effect.runPromise(
      on.http.request({
        method: 'GET',
        url: `${DRIVE_API}/files/dataroom?fields=id,name`,
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }),
    )
    expect(JSON.parse(list.body)).toEqual({
      id: 'dataroom',
      name: 'Acme Data Room',
    })

    const off = await secretsOf(null)
    const refused = await Effect.runPromiseExit(off.secrets.accessToken())
    expect(Exit.isFailure(refused)).toBe(true)
  })
})

describe('google-drive with the fakes off', () => {
  it('degrades with “missing connection”', async () => {
    const root = pluginsRootWith('google-drive-off', ['google-drive'])
    await insertRow()
    const { verdicts } = await Effect.runPromise(
      reconcilePlugins({
        pluginsRoot: root,
        only: 'google-drive',
        fakes: null,
      }),
    )
    expect(verdicts.map((v) => [v.id, v.status, v.reason])).toEqual([
      ['google-drive', 'degraded', 'missing connection'],
    ])
  })

  it('stands in for nothing outside a workspace', () => {
    expect(cassetteProviders(null).standIn('google-drive')).toBeNull()
  })
})
