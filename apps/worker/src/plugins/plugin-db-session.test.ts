import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Effect } from 'effect'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { dropPluginSchemaStatement } from '@spaces/core/writes/plugins/schema'
import { PluginDb } from '@spaces/sdk'
import { PluginDbLive, migratePlugin } from './plugin-db'

/**
 * What plugin SQL leaves on a pooled connection. The pool holds one
 * connection, so a connection the plugin handed back would be the very one
 * the next statement runs on, as core's next query on the shared pool would.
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

const session = async () =>
  (
    await pool.query<{
      who: string
      path: string
      tz: string
      temps: string
      locks: string
    }>(
      `select current_user::text || '/' || session_user::text as who,
              current_setting('search_path') as path,
              current_setting('statement_timeout') as tz,
              (select count(*) from pg_class where relpersistence = 't')::text as temps,
              (select count(*) from pg_locks
                 where locktype = 'advisory' and pid = pg_backend_pid())::text as locks`,
    )
  ).rows.at(0)

const migrations = (files: Record<string, string>) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spaces-plugin-session-'))
  for (const [name, text] of Object.entries(files))
    writeFileSync(path.join(dir, name), text)
  return dir
}

const migrate = (dir: string) =>
  Effect.runPromise(migratePlugin(ID, dir, { pool }).pipe(Effect.result))

const query = (text: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* PluginDb).query(text, [])
    }).pipe(
      Effect.provide(PluginDbLive({ capabilityId: ID }, { pool })),
      Effect.result,
    ),
  )

describe('plugin SQL leaves the pooled connection as it found it', () => {
  for (const statement of [
    'set search_path to pg_catalog',
    'set statement_timeout = 1234',
    'set role plugin_runtime',
    'set session authorization plugin_runtime',
    'create temp table entity (id int)',
    'select pg_advisory_lock(4242)',
  ])
    it(`after the live port runs \`${statement}\``, async () => {
      await migrate(migrations({}))
      const before = await session()
      const ran = await query(statement)
      expect(ran._tag === 'Failure' ? ran.failure.reason : 'ok').toBe('ok')
      expect(await session()).toEqual(before)
    })

  it('after a migration runs a session SET', async () => {
    const before = await session()
    const done = await migrate(
      migrations({
        '0001.sql':
          'create table t (id int);\nset search_path to pg_catalog;\nset statement_timeout = 1234;',
      }),
    )
    expect(done._tag === 'Failure' ? done.failure.reason : 'ok').toBe('ok')
    expect(await session()).toEqual(before)
  })
})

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

describe('a migration that uses a savepoint', () => {
  it('is not refused for rolling back to it, in any spelling', async () => {
    const done = await migrate(
      migrations({
        '0001.sql': [
          'savepoint a;',
          'create table first (id int);',
          'rollback to savepoint a;',
          'savepoint b;',
          'rollback work to savepoint b;',
          'savepoint c;',
          'rollback transaction to c;',
          'release savepoint c;',
          'create table second (id int);',
        ].join('\n'),
      }),
    )
    expect(done._tag === 'Failure' ? done.failure.reason : 'ok').toBe('ok')
  })
})
