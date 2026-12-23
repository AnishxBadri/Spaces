import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * No second write path to entity_space, held by grep: the `tagIntoSpace`
 * program and the `space_tag` accept branch both reach the table through
 * `insertSpaceTag`, and neither spells an insert of its own.
 * - The allowlist is every production module inserting into `entity_space`.
 *   Only `insertSpaceTag`'s module *tags*; the others *file* at birth or on a
 *   refile, not a person or model placing a record in the tree.
 * - A new inserter fails here until routed through `insertSpaceTag` or added
 *   below with its reason.
 */

const SRC = join(import.meta.dirname, '..', '..')
const CORE = join(SRC, '..', '..', '..', 'packages', 'core', 'src')
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')
const INSERT = /\.insert\(\s*entitySpace\s*\)/

function walk(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return walk(full)
    return /\.tsx?$/.test(name) ? [full] : []
  })
}

describe('one entity_space insert for tagging', () => {
  it('tagIntoSpace tags through tagByHand, which calls insertSpaceTag', () => {
    const src = read('lib/spaces/hand-tag.ts')
    const start = src.indexOf('export const tagIntoSpaceProgram')
    const end = src.indexOf('export const untagFromSpaceProgram')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, end)
    expect(body).toContain('tagByHand(')
    expect(body).toContain('emitDomainEvent(emit)')
    expect(src).not.toMatch(INSERT)
    expect(read('lib/server/companies.ts')).not.toMatch(INSERT)
    const tag = read('lib/spaces/tag.ts')
    const hand = tag.slice(tag.indexOf('export async function tagByHand'))
    expect(hand).toContain('insertSpaceTag(tx')
  })

  it('Move here goes through the hand writers and spells no filing SQL', () => {
    const src = read('lib/spaces/split.ts')
    expect(src).toContain('untagByHand(tx')
    expect(src).toContain('tagByHand(tx')
    expect(src).not.toMatch(INSERT)
    expect(src).not.toMatch(/\.delete\(\s*entitySpace\s*\)/)
  })

  it('a new tag hands back the filed event its callers dispatch after the commit', () => {
    expect(read('lib/spaces/tag.ts')).toContain('filed(input.entityId')
    expect(read('lib/ai/propose.ts')).toContain('owed.push(emit)')
  })

  it('accept() has exactly one space_tag branch, and it calls insertSpaceTag', () => {
    const src = read('lib/ai/propose.ts')
    expect(src.match(/row\.kind === 'space_tag'/g)).toHaveLength(1)
    // The space tag's branch, and `fileDiscovered` for the discovery cards.
    expect(src.match(/insertSpaceTag\(/g)).toHaveLength(2)
    expect(src).not.toMatch(INSERT)
  })

  it('the only production modules inserting into entity_space are the known ones', () => {
    // Document birth is in core's write half, so core's source is walked too
    // and named with a `core:` prefix.
    const production = (root: string, prefix: string) =>
      walk(root)
        .filter((f) => !/\.test\.tsx?$/.test(f) && !f.includes('/seeds/'))
        .filter((f) => INSERT.test(readFileSync(f, 'utf8')))
        .map((f) => prefix + relative(root, f))
    const inserting = [
      ...production(SRC, ''),
      ...production(CORE, 'core:'),
    ].sort()
    expect(inserting).toEqual([
      'core:writes/documents/birth.ts',
      'lib/documents/refile.ts',
      'lib/notes/create.ts',
      'lib/notes/new-version.ts',
      'lib/spaces/tag.ts',
    ])
  })
})

describe('every filing change reaches chunk.sensitive', () => {
  const DELETE = /\.delete\(\s*entitySpace\s*\)/
  const modules = (pattern: RegExp) => [
    ...walk(SRC)
      .filter((f) => !/\.test\.tsx?$/.test(f) && !f.includes('/seeds/'))
      .filter((f) => pattern.test(readFileSync(f, 'utf8'))),
    ...walk(CORE)
      .filter((f) => !/\.test\.tsx?$/.test(f) && !f.includes('/seeds/'))
      .filter((f) => pattern.test(readFileSync(f, 'utf8'))),
  ]

  it('each module inserting into entity_space raises in the same transaction', () => {
    const inserters = modules(INSERT)
    expect(inserters).toHaveLength(5)
    for (const f of inserters)
      expect(readFileSync(f, 'utf8'), f).toContain('raiseSensitivity(tx')
  })

  it('each module deleting from entity_space enqueues the restamp', () => {
    const deleters = modules(DELETE)
    expect(deleters.map((f) => relative(SRC, f)).sort()).toEqual([
      'lib/documents/refile.ts',
      'lib/spaces/tag.ts',
    ])
    for (const f of deleters) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).toContain('stampedSensitive(')
      expect(src, f).toContain('enqueueRestamp(')
    }
  })

  it('every hand untag restamps after the commit', () => {
    // untagByHand runs in a transaction; its programs restamp after it. An
    // accepted removal proposal is a hand untag by the accepter.
    const callers = (needle: string, own: string) =>
      walk(SRC)
        .filter((f) => !/\.test\.tsx?$/.test(f))
        .filter((f) => readFileSync(f, 'utf8').includes(needle))
        .map((f) => relative(SRC, f))
        .filter((f) => f !== own)
        .sort()
    expect(callers('untagByHand', 'lib/spaces/tag.ts')).toEqual([
      'lib/ai/propose.ts',
      'lib/import/filings.ts',
      'lib/spaces/hand-tag.ts',
      'lib/spaces/split.ts',
    ])
    expect(callers('moveHereProgram', 'lib/spaces/split.ts')).toEqual([
      'lib/server/spaces.ts',
    ])
    for (const f of [
      'lib/ai/propose.ts',
      'lib/import/filings.ts',
      'lib/spaces/hand-tag.ts',
      'lib/server/spaces.ts',
    ])
      expect(read(f), f).toMatch(/restampUntagged(Program)?\(/)
  })
})
