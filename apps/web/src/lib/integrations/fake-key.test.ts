import { Effect, Schema } from 'effect'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { integration } from '@spaces/db/schema'
import { defineManifest, toManifestJson } from '@spaces/sdk'
import { jsonRecord, toJson } from '@spaces/core/json'
import { integrationLedgerProgram } from './ledger'

/**
 * A plugin that requires a key and has none: under `SPACES_FAKE_PROVIDERS=1`
 * the worker hands an in-repo fake's plugin a stand-in key, so the web reads
 * it as running. With the switch off nothing changes: it still needs a key.
 */

const keyed = (id: string) =>
  jsonRecord(
    toJson(
      toManifestJson(
        defineManifest({
          manifestVersion: 1,
          id,
          version: '0.1.0',
          sdk: '^1.4',
          name: id,
          description: 'Answers company fields.',
          roles: ['enrichment'],
          requires: { credential: { kind: 'enrichment', scope: 'workspace' } },
          settings: Schema.Struct({}),
          jobs: { enrichCompany: { trigger: 'action', uses: ['Facts'] } },
        }),
      ),
    ),
  )

beforeAll(async () => {
  // Apollo commits a cassette under plugins/; no plugin named acme-data does.
  await db.insert(integration).values(
    ['apollo', 'acme-data'].map((capabilityId) => ({
      capabilityId,
      version: '0.1.0',
      enabled: true,
      status: 'enabled' as const,
      manifest: keyed(capabilityId),
    })),
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const states = async () =>
  Object.fromEntries(
    (await Effect.runPromise(integrationLedgerProgram())).map((r) => [
      r.pluginId,
      r.state,
    ]),
  )

describe('a keyed plugin with no key', () => {
  it('needs a key with the fake switch off, though its fake is in the repo', async () => {
    vi.stubEnv('SPACES_FAKE_PROVIDERS', '')
    expect(await states()).toEqual({
      apollo: 'needs-key',
      'acme-data': 'needs-key',
    })
    vi.stubEnv('SPACES_FAKE_PROVIDERS', '0')
    expect((await states())['apollo']).toBe('needs-key')
  })

  it('runs under the fake switch when its fake is in the repo, and still needs one when not', async () => {
    vi.stubEnv('SPACES_FAKE_PROVIDERS', '1')
    expect(await states()).toEqual({
      apollo: 'enabled',
      'acme-data': 'needs-key',
    })
  })
})
