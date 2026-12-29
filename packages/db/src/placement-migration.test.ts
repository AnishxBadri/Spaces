import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS_FOLDER } from './migrate'

/**
 * The migration that gives a filing its strength, reason, day and example
 * mark, run against filings that predate it: a database is migrated to the
 * entry before it, given two filings, then migrated the rest of the way. A
 * second database takes the whole journal from empty. Both are throwaways
 * beside this worker's own.
 */

const TAG = '0105_placement'
const BASE = new URL(process.env.DATABASE_URL!).pathname.slice(1)
const TEST_DB = `${BASE}_placement`
const EMPTY_DB = `${BASE}_placement_empty`

const SPACE = '00000000-0000-0000-0000-00000000000a'
const CO_A = '00000000-0000-0000-0000-0000000000a1'
const CO_B = '00000000-0000-0000-0000-0000000000b1'

const urlFor = (db: string) => {
  const u = new URL(process.env.DATABASE_URL!)
  u.pathname = `/${db}`
  return u.toString()
}

async function exec<T extends pg.QueryResultRow>(
  url: string,
  sql: string,
): Promise<Array<T>> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query<T>(sql)).rows
  } finally {
    await client.end()
  }
}

async function migrateTo(url: string, folder: string) {
  const db = drizzle(url)
  try {
    await migrate(db, { migrationsFolder: folder })
  } finally {
    await db.$client.end()
  }
}

/** The enum's labels, in declared order. */
const labels = (url: string, type: string) =>
  exec<{ label: string }>(
    url,
    `select e.enumlabel as label from pg_enum e
       join pg_type t on t.oid = e.enumtypid
      where t.typname = '${type}' order by e.enumsortorder`,
  ).then((rows) => rows.map((r) => r.label))

describe(`${TAG} (real database)`, () => {
  const adminUrl = urlFor('postgres')
  const testUrl = urlFor(TEST_DB)
  const emptyUrl = urlFor(EMPTY_DB)
  let tmpRoot = ''

  beforeAll(async () => {
    for (const db of [TEST_DB, EMPTY_DB]) {
      await exec(adminUrl, `drop database if exists ${db} with (force)`)
      await exec(adminUrl, `create database ${db}`)
    }

    // The journal as it stood the moment before this migration.
    tmpRoot = mkdtempSync(path.join(tmpdir(), 'placement-'))
    const before = path.join(tmpRoot, 'drizzle')
    cpSync(MIGRATIONS_FOLDER, before, { recursive: true })
    const journalPath = path.join(before, 'meta/_journal.json')
    const parsed: { entries: Array<{ tag: string }> } = JSON.parse(
      readFileSync(journalPath, 'utf8'),
    )
    const cut = parsed.entries.findIndex((e) => e.tag === TAG)
    expect(cut).toBeGreaterThan(0)
    parsed.entries = parsed.entries.slice(0, cut)
    writeFileSync(journalPath, JSON.stringify(parsed, null, 2))
    await migrateTo(testUrl, before)

    await exec(
      testUrl,
      `insert into entity (id, kind, canonical_name) values
         ('${SPACE}', 'space', 'Storage'),
         ('${CO_A}', 'company', 'A'), ('${CO_B}', 'company', 'B');
       insert into space (entity_id, slug, path) values
         ('${SPACE}', 'storage', 'storage');
       insert into entity_space (entity_id, space_id, source, created_at) values
         ('${CO_A}', '${SPACE}', 'manual', '2026-01-01T00:00:00Z'),
         ('${CO_B}', '${SPACE}', 'ai', '2026-02-01T00:00:00Z');`,
    )

    await migrateTo(testUrl, MIGRATIONS_FOLDER)
    await migrateTo(emptyUrl, MIGRATIONS_FOLDER)
  }, 180_000)

  afterAll(async () => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true })
    for (const db of [TEST_DB, EMPTY_DB])
      await exec(adminUrl, `drop database if exists ${db} with (force)`)
  }, 120_000)

  it('reads an existing filing as does, no example, placed when it was filed', async () => {
    const rows = await exec<{
      entity_id: string
      strength: string
      is_example: boolean
      reason: unknown
      reason_example_id: string | null
      placed_on_filing: boolean
    }>(
      testUrl,
      `select entity_id, strength::text as strength, is_example, reason,
              reason_example_id, placed_at = created_at as placed_on_filing
         from entity_space order by created_at`,
    )
    expect(rows).toEqual([
      {
        entity_id: CO_A,
        strength: 'does',
        is_example: false,
        reason: null,
        reason_example_id: null,
        placed_on_filing: true,
      },
      {
        entity_id: CO_B,
        strength: 'does',
        is_example: false,
        reason: null,
        reason_example_id: null,
        placed_on_filing: true,
      },
    ])
  })

  it('gives a new filing the same defaults', async () => {
    await exec(
      testUrl,
      `insert into entity (id, kind, canonical_name)
         values ('00000000-0000-0000-0000-0000000000c1', 'company', 'C');
       insert into entity_space (entity_id, space_id)
         values ('00000000-0000-0000-0000-0000000000c1', '${SPACE}');`,
    )
    const rows = await exec<{ strength: string; is_example: boolean }>(
      testUrl,
      `select strength::text as strength, is_example from entity_space
        where entity_id = '00000000-0000-0000-0000-0000000000c1'
          and placed_at is not null`,
    )
    expect(rows).toEqual([{ strength: 'does', is_example: false }])
  })

  it('lands the same schema from empty and from the entry before', async () => {
    for (const url of [testUrl, emptyUrl]) {
      expect(await labels(url, 'placement_strength')).toEqual([
        'does',
        'adjacent',
      ])
      expect(await labels(url, 'placement_outcome')).toEqual([
        'placed',
        'no_match',
        'no_material',
      ])
      expect((await labels(url, 'chunk_source_kind')).slice(-1)).toEqual([
        'space',
      ])
      expect((await labels(url, 'suggestion_kind')).slice(-2)).toEqual([
        'space_propose',
        'space_split',
      ])
      expect((await labels(url, 'ai_run_status')).slice(-2)).toEqual([
        'parked',
        'waiting',
      ])
      const tables = await exec<{ name: string }>(
        url,
        `select table_name as name from information_schema.tables
          where table_name in ('placement_check', 'domain_event_outbox')
          order by table_name`,
      )
      expect(tables.map((t) => t.name)).toEqual([
        'domain_event_outbox',
        'placement_check',
      ])
      const pending = await exec<{ def: string }>(
        url,
        `select indexdef as def from pg_indexes
          where indexname = 'domain_event_outbox_pending_idx'`,
      )
      expect(pending.at(0)?.def).toMatch(/WHERE \(dispatched_at IS NULL\)/)
    }
  })

  it('keeps a placement check and an example reason pointing at a real record', async () => {
    await expect(
      exec(
        testUrl,
        `insert into placement_check (entity_id, outcome)
           values ('00000000-0000-0000-0000-0000000000ff', 'placed')`,
      ),
    ).rejects.toThrow(/placement_check_entity_id_entity_id_fk/)
    await expect(
      exec(
        testUrl,
        `update entity_space
            set reason_example_id = '00000000-0000-0000-0000-0000000000ff'
          where entity_id = '${CO_A}'`,
      ),
    ).rejects.toThrow(/entity_space_reason_example_id_entity_id_fk/)
  })

  it('lets a proposed space or split stand without a record, and no other record kind', async () => {
    for (const url of [testUrl, emptyUrl]) {
      await exec(
        url,
        `insert into suggestion (kind, payload, proposed_by_type)
           values ('space_propose', '{}', 'system'), ('space_split', '{}', 'system')`,
      )
      await expect(
        exec(
          url,
          `insert into suggestion (kind, payload, proposed_by_type)
             values ('space_tag', '{}', 'system')`,
        ),
      ).rejects.toThrow(/suggestion_entity_present/)
    }
  })
})
