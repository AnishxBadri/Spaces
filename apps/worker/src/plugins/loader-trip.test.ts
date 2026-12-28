import { cpSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { eq, isNotNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { integration } from '@spaces/db/schema'
import { dropPluginSchemaStatement } from '@spaces/core/writes/plugins/schema'
import { BREAKER_REASON } from '../run-job'
import { reconcilePlugins } from './loader'
import type * as PluginDbModule from './plugin-db'

/**
 * The breaker trips while the loader is mid-check on a row it read as
 * enabled: the loader's write must not lift the trip. The trip is made to
 * commit inside step 5, between the loader's read and its write.
 */

const trip = vi.hoisted(() => {
  const state: { id: string | null } = { id: null }
  return state
})

vi.mock('./plugin-db', async (importOriginal) => {
  const real = await importOriginal<typeof PluginDbModule>()
  const { db: database } = await import('@spaces/db')
  const { integration: table } = await import('@spaces/db/schema')
  const { eq: same } = await import('drizzle-orm')
  const { BREAKER_REASON: reason } = await import('../run-job')
  const { Effect: E } = await import('effect')
  return {
    ...real,
    migratePlugin: (...args: Parameters<typeof real.migratePlugin>) =>
      E.promise(async () => {
        if (trip.id !== null)
          await database
            .update(table)
            .set({ status: 'disabled', lastError: reason })
            .where(same(table.id, trip.id))
      }).pipe(E.andThen(real.migratePlugin(...args))),
  }
})

const fixtures = fileURLToPath(
  new URL('../../../../plugins/_fixtures/', import.meta.url),
)

beforeEach(async () => {
  await db.delete(integration).where(isNotNull(integration.id))
  await db.execute(dropPluginSchemaStatement('tabled'))
})

describe('a trip during a reconcile', () => {
  it('stands: the row stays disabled with the breaker’s reason', async () => {
    const root = path.join(
      mkdtempSync(path.join(tmpdir(), 'spaces-loader-trip-')),
      'plugins',
    )
    const dir = path.join(root, 'tabled', 'current')
    mkdirSync(dir, { recursive: true })
    cpSync(path.join(fixtures, 'tabled', 'dist'), dir, { recursive: true })
    const inserted = (
      await db
        .insert(integration)
        .values({
          capabilityId: 'tabled',
          version: '0.1.0',
          enabled: true,
          status: 'enabled',
          lastError: 'defect: an earlier failure',
        })
        .returning()
    ).at(0)
    if (inserted === undefined) throw new Error('no integration row')
    trip.id = inserted.id
    try {
      await Effect.runPromise(reconcilePlugins({ pluginsRoot: root }))
    } finally {
      trip.id = null
    }
    const after = (
      await db.select().from(integration).where(eq(integration.id, inserted.id))
    ).at(0)
    expect(after).toMatchObject({
      status: 'disabled',
      lastError: BREAKER_REASON,
    })
  })
})
