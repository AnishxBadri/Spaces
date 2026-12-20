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
 * The migration that moves criteria and definitions into `standing_line`, run
 * against rows that hold them: a database is migrated to the entry before it,
 * given spaces and terms with and without text, then migrated the rest of the
 * way. Runs in a throwaway database beside this worker's own.
 */

const TAG = '0101_standing_line'
const TEST_DB = `${new URL(process.env.DATABASE_URL!).pathname.slice(1)}_standing`

const SPACE_A = '00000000-0000-0000-0000-00000000000a'
const SPACE_B = '00000000-0000-0000-0000-00000000000b'
const SPACE_C = '00000000-0000-0000-0000-00000000000c'
const TERM_A = '00000000-0000-0000-0000-0000000000a1'
const TERM_B = '00000000-0000-0000-0000-0000000000b1'

describe(`${TAG} (real database)`, () => {
  let adminUrl = ''
  let testUrl = ''
  let tmpRoot = ''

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

  async function run(sql: string) {
    const client = new pg.Client({ connectionString: testUrl })
    await client.connect()
    try {
      await client.query(sql)
    } finally {
      await client.end()
    }
  }

  async function migrateTo(folder: string) {
    const db = drizzle(testUrl)
    try {
      await migrate(db, { migrationsFolder: folder })
    } finally {
      await db.$client.end()
    }
  }

  beforeAll(async () => {
    const admin = new URL(process.env.DATABASE_URL!)
    admin.pathname = '/postgres'
    adminUrl = admin.toString()
    const test = new URL(process.env.DATABASE_URL!)
    test.pathname = `/${TEST_DB}`
    testUrl = test.toString()

    await exec(adminUrl, `drop database if exists ${TEST_DB} with (force)`)
    await exec(adminUrl, `create database ${TEST_DB}`)

    // The journal as it stood the moment before this migration.
    tmpRoot = mkdtempSync(path.join(tmpdir(), 'standing-line-'))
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
    await migrateTo(before)

    // A: criteria changed twice (the later change signs the line). B:
    // criteria with no activity. C: none. Term A defined, term B blank.
    await run(
      `insert into "user" (id, name, email) values
         ('u1', 'U', 'u@example.test'), ('u2', 'V', 'v@example.test');
       insert into entity (id, kind, canonical_name) values
         ('${SPACE_A}', 'space', 'A'), ('${SPACE_B}', 'space', 'B'),
         ('${SPACE_C}', 'space', 'C'),
         ('${TERM_A}', 'term', 'PUE'), ('${TERM_B}', 'term', 'ARR');
       insert into space (entity_id, slug, path, criteria) values
         ('${SPACE_A}', 'a', 'a', 'Grid storage'),
         ('${SPACE_B}', 'b', 'b', 'Cooling'),
         ('${SPACE_C}', 'c', 'c', null);
       insert into activity (actor_id, verb, subject_entity_id, meta, at) values
         ('u1', 'space.criteria_changed', '${SPACE_A}', '{}', '2026-01-01T00:00:00Z'),
         ('u2', 'space.criteria_changed', '${SPACE_A}', '{}', '2026-02-01T00:00:00Z');
       insert into term (entity_id, name, definition_md) values
         ('${TERM_A}', 'PUE', 'Power usage effectiveness'),
         ('${TERM_B}', 'ARR', '');`,
    )

    await migrateTo(MIGRATIONS_FOLDER)
  }, 120_000)

  afterAll(async () => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true })
    if (adminUrl)
      await exec(adminUrl, `drop database if exists ${TEST_DB} with (force)`)
  }, 120_000)

  it('holds every old criteria and definition as a live line', async () => {
    const rows = await exec<{
      kind: string
      space_id: string | null
      term_id: string | null
      text: string
      created_by: string | null
      dated: boolean
      live: boolean
    }>(
      testUrl,
      `select kind::text as kind, space_id, term_id, text, created_by,
              created_at = '2026-02-01T00:00:00Z' as dated,
              ended_at is null as live
         from standing_line order by text`,
    )
    expect(rows).toEqual([
      {
        kind: 'criteria',
        space_id: SPACE_B,
        term_id: null,
        text: 'Cooling',
        created_by: null,
        dated: false,
        live: true,
      },
      {
        kind: 'criteria',
        space_id: SPACE_A,
        term_id: null,
        text: 'Grid storage',
        created_by: 'u2',
        dated: true,
        live: true,
      },
      {
        kind: 'definition',
        space_id: null,
        term_id: TERM_A,
        text: 'Power usage effectiveness',
        created_by: null,
        dated: false,
        live: true,
      },
    ])
  })

  it('drops the two columns', async () => {
    const cols = await exec<{ name: string }>(
      testUrl,
      `select table_name || '.' || column_name as name
         from information_schema.columns
        where (table_name = 'space' and column_name = 'criteria')
           or (table_name = 'term' and column_name = 'definition_md')`,
    )
    expect(cols).toEqual([])
  })

  it('refuses a second live criteria line for a space', async () => {
    await expect(
      run(
        `insert into standing_line (kind, space_id, text)
         values ('criteria', '${SPACE_A}', 'Second')`,
      ),
    ).rejects.toThrow(/standing_line_live_criteria_unique/)
  })

  it('refuses a second live definition for a term', async () => {
    await expect(
      run(
        `insert into standing_line (kind, term_id, text)
         values ('definition', '${TERM_A}', 'Second')`,
      ),
    ).rejects.toThrow(/standing_line_live_definition_unique/)
  })

  it('admits a fund guidance_line suggestion with no record, and nothing else', async () => {
    await run(
      `insert into suggestion (kind, payload, proposed_by_type)
       values ('guidance_line', '{}', 'system')`,
    )
    await expect(
      run(
        `insert into suggestion (kind, payload, proposed_by_type)
         values ('space_untag', '{}', 'system')`,
      ),
    ).rejects.toThrow(/suggestion_entity_present/)
  })
})
