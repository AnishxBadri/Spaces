import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * One writer for a filing, held by grep: only the filing writer inserts
 * into, updates or deletes from `entity_space`, through drizzle or in raw
 * SQL, so no path can write a person's pin past the rule that the app never
 * changes one.
 * - Tests are exempt; they build fixtures.
 * - The seeds are exempt: they build a demo or dev workspace in bulk on an
 *   empty one, every row a person's filing by construction.
 * - Merge and delete do not spell the table: they walk `ENTITY_REFS` and
 *   rewrite or drop every reference to one entity, whatever its table, and
 *   a filing goes with the record it belongs to.
 */

const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..')
const TREES = [
  'packages/core/src',
  'packages/db/src',
  'apps/web/src',
  'apps/worker/src',
  'plugins',
]
const EXEMPT = ['apps/web/src/lib/seeds/']

const WRITES =
  /\.(?:insert|update|delete)\(\s*entitySpace\b|\b(?:insert\s+into|update|delete\s+from)\s+(?:"?entity_space\b|\$\{\s*entitySpace\s*\})/i

function walk(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return walk(full)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

describe('the filing write fence', () => {
  it('only the filing writer inserts into, updates or deletes from entity_space', () => {
    const writers = TREES.flatMap((tree) => walk(join(ROOT, tree)))
      .map((f) => relative(ROOT, f))
      .filter((f) => !EXEMPT.some((dir) => f.startsWith(dir)))
      .filter((f) => WRITES.test(readFileSync(join(ROOT, f), 'utf8')))
      .sort()
    expect(writers).toEqual(['packages/core/src/writes/filings/write.ts'])
  })

  it('catches a write in each shape it takes', () => {
    for (const shape of [
      'tx.insert(entitySpace).values(row)',
      'tx.update(entitySpace).set({ strength })',
      'db.delete(entitySpace).where(at)',
      'insert into entity_space (entity_id, space_id)',
      'update "entity_space" set source = ',
      'delete from entity_space where',
      'sql`delete from ${entitySpace} where`',
    ])
      expect(WRITES.test(shape), shape).toBe(true)
    for (const read of [
      'db.select().from(entitySpace)',
      'select 1 from entity_space es',
      'join entity_space es on',
    ])
      expect(WRITES.test(read), read).toBe(false)
  })
})
