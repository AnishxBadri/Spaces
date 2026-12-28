import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Effect } from 'effect'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { dropPluginSchemaStatement } from '@spaces/core/writes/plugins/schema'
import { migratePlugin } from './plugin-db'

/**
 * Plugin migrations on a pool of one connection, as the loader runs them.
 */

const ID = 'session-leak'
let pool: Pool

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
})
afterAll(async () => {
  await pool.end()
})
beforeEach(async () => {
  await db.execute(dropPluginSchemaStatement(ID))
  await db.execute(sql`drop table if exists public.first, public.second`)
})

const migrations = (files: Record<string, string>) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spaces-plugin-session-'))
  for (const [name, text] of Object.entries(files))
    writeFileSync(path.join(dir, name), text)
  return dir
}

const migrate = (dir: string) =>
  Effect.runPromise(migratePlugin(ID, dir, { pool }).pipe(Effect.result))

describe('a migration that ends the transaction itself', () => {
  for (const control of [
    'commit',
    'end',
    'rollback',
    'begin',
    'start transaction',
  ])
    it(`\`${control};\` is refused before anything in its file applies`, async () => {
      const done = await migrate(
        migrations({
          '0001.sql': `create table first (id int);\n${control};\ncreate table second (id int);`,
        }),
      )
      expect(done._tag).toBe('Failure')
      // Neither in the plugin's schema nor, past its transaction, in public.
      const tables = (
        await pool.query<{ name: string }>(
          `select table_schema || '.' || table_name as name
             from information_schema.tables
            where table_name in ('first', 'second') order by 1`,
        )
      ).rows.map((r) => r.name)
      expect(tables).toEqual([])
    })
})
