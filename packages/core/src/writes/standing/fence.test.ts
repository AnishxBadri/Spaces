import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A standing line is never edited and has one write path and one reader,
 * held by grep: only the line writer inserts into or updates
 * `standing_line`, and only the reader selects from it, through drizzle or
 * in raw SQL. A person's memory is private, so a select anywhere else could
 * read it past the reader's rule of whose lines a context may see. Tests are
 * exempt; they build fixtures.
 */

const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..')
const TREES = [
  'packages/core/src',
  'packages/db/src',
  'apps/web/src',
  'apps/worker/src',
  'plugins',
]

const WRITES =
  /\.(?:insert|update)\(\s*standingLine\b|\b(?:insert\s+into|update)\s+"?standing_line\b/i

const READS =
  /\.(?:from|(?:left|right|inner|full|cross)?[jJ]oin\w*)\(\s*standingLine\b|\$\{\s*standingLine\s*\}|\bquery\.standingLine\b|\b(?:from|join)\s+"?standing_line\b/

function walk(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return walk(full)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

describe('the standing-line write fence', () => {
  it('only the line writer inserts into or updates standing_line', () => {
    const writers = TREES.flatMap((tree) => walk(join(ROOT, tree)))
      .filter((f) => WRITES.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .sort()
    expect(writers).toEqual(['packages/core/src/writes/standing/write.ts'])
  })

  it('only the line reader selects from standing_line', () => {
    const readers = TREES.flatMap((tree) => walk(join(ROOT, tree)))
      .filter((f) => READS.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .sort()
    expect(readers).toEqual(['packages/core/src/writes/standing/read.ts'])
  })

  it('catches a select in each shape it takes', () => {
    for (const shape of [
      'db.select().from(standingLine)',
      '.innerJoin(standingLine, eq(a, b))',
      'sql`select 1 from ${standingLine}`',
      'db.query.standingLine.findMany()',
      'select text from "standing_line"',
      'left join standing_line l on',
    ])
      expect(READS.test(shape)).toBe(true)
    expect(READS.test('db.update(standingLine)')).toBe(false)
  })
})
