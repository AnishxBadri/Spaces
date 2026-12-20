import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A standing line is never edited and has one write path, held by grep: only
 * the line writer inserts into or updates `standing_line`, through drizzle or
 * in raw SQL. Everything else reaches it through `setSpaceCriteriaLine` and
 * `setTermDefinitionLine`. Tests are exempt; they build fixtures.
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
})
