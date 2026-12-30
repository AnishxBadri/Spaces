import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, entitySpace } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { createSpaceRow } from '#/lib/server/shared'
import { tagIntoSpaceProgram, untagFromSpaceProgram } from './hand-tag'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * Tagging reaches `entity_space` through `insertSpaceTag`, and that through
 * the filing writer: the `tagIntoSpace` program and the `space_tag` accept
 * branch spell no filing SQL of their own. That nothing else writes the
 * table is the filing writer's fence test, in core.
 */

const SRC = join(import.meta.dirname, '..', '..')
const CORE = join(SRC, '..', '..', '..', 'packages', 'core', 'src')
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')
const WRITER = readFileSync(join(CORE, 'writes', 'filings', 'write.ts'), 'utf8')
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
    expect(body).toContain('drainEventsProgram()')
    expect(src).not.toMatch(INSERT)
    expect(read('lib/server/companies.ts')).not.toMatch(INSERT)
    const tag = read('lib/spaces/tag.ts')
    const hand = tag.slice(tag.indexOf('export async function tagByHand'))
    expect(hand).toContain('insertSpaceTag(tx')
  })

  it('Move here goes through the filing writer and spells no filing SQL', () => {
    const src = read('lib/spaces/split.ts')
    expect(src).toContain('moveFiling(tx')
    expect(src).not.toMatch(INSERT)
    expect(src).not.toMatch(/\.delete\(\s*entitySpace\s*\)/)
  })

  it('a new tag writes its filed event to the outbox, which its callers drain after the commit', () => {
    expect(read('lib/spaces/tag.ts')).toContain('fileByPerson(tx, input)')
    expect(WRITER).toContain('filed(entityId, kind, spaceId)')
    expect(WRITER).toContain('await recordEvent(')
    expect(read('lib/ai/propose.ts')).toContain('owed.push(emit)')
  })

  it('accept() has exactly one space_tag branch, and it calls insertSpaceTag', () => {
    const src = read('lib/ai/propose.ts')
    expect(src.match(/row\.kind === 'space_tag'/g)).toHaveLength(1)
    // The space tag's branch, and `fileDiscovered` for the discovery cards.
    expect(src.match(/insertSpaceTag\(/g)).toHaveLength(2)
    expect(src).not.toMatch(INSERT)
  })
})

describe('every filing change reaches chunk.sensitive', () => {
  it('a new filing raises in the same transaction, in the writer', () => {
    const insert = WRITER.slice(WRITER.indexOf('async function afterInsert'))
    expect(insert).toContain('raiseSensitivity(tx')
    // Every inserting writer hands its new row to it.
    expect(WRITER.match(/\.insert\(entitySpace\)/g)).toHaveLength(4)
    expect(WRITER.match(/emit: await afterInsert\(tx/g)).toHaveLength(4)
  })

  it('each module removing a filing restamps after the commit', () => {
    const removers = (needle: RegExp) =>
      walk(SRC)
        .filter((f) => !/\.test\.tsx?$/.test(f))
        .filter((f) => needle.test(readFileSync(f, 'utf8')))
        .map((f) => relative(SRC, f))
        .sort()
    expect(
      removers(
        /\b(?:unfileByPerson|markPlacementWrong|moveFiling|moveFilingInSplit)\(tx/,
      ),
    ).toEqual([
      'lib/ai/propose.ts',
      'lib/documents/refile.ts',
      'lib/spaces/placement.ts',
      'lib/spaces/split.ts',
      'lib/spaces/tag.ts',
    ])
    expect(read('lib/documents/refile.ts')).toContain('stampedSensitive(')
    expect(read('lib/documents/refile.ts')).toContain('enqueueRestamp(')
    expect(read('lib/spaces/placement.ts')).toContain('restampUntagged(')
    expect(read('lib/ai/propose.ts')).toContain('restampUntaggedProgram(')
    const tag = read('lib/spaces/tag.ts')
    expect(tag).toContain('stampedSensitive(')
    expect(tag).toContain('enqueueRestamp(')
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

describe('the history an untag writes', () => {
  const me = FIXTURE_ACTOR.id

  async function aCompany(name: string): Promise<string> {
    const row = (
      await db
        .insert(entity)
        .values({ kind: 'company', canonicalName: name, createdBy: me })
        .returning({ id: entity.id })
    ).at(0)
    if (!row) throw new Error('entity insert returned nothing')
    return row.id
  }

  const lines = async (entityId: string, spaceId: string, verb: string) =>
    (
      await db
        .select({ id: activity.id })
        .from(activity)
        .where(
          and(
            eq(activity.subjectEntityId, entityId),
            eq(activity.objectEntityId, spaceId),
            eq(activity.verb, verb),
          ),
        )
    ).length

  const isFiled = async (entityId: string, spaceId: string) =>
    (
      await db
        .select({ id: entitySpace.entityId })
        .from(entitySpace)
        .where(
          and(
            eq(entitySpace.entityId, entityId),
            eq(entitySpace.spaceId, spaceId),
          ),
        )
    ).length === 1

  const run = (op: 'tag' | 'untag', entityId: string, spaceId: string) =>
    Effect.runPromise(
      (op === 'tag' ? tagIntoSpaceProgram : untagFromSpaceProgram)({
        entityId,
        spaceId,
        actorId: me,
      }),
    )

  it('writes no line for a record that was never filed in the space', async () => {
    const sp = await createSpaceRow('Harbour logistics', null, me)
    const id = await aCompany('Quayside Freight')
    await run('untag', id, sp)
    expect(await lines(id, sp, 'space.untagged')).toBe(0)
  })

  it('writes one line for tag, untag, untag', async () => {
    const sp = await createSpaceRow('Harbour logistics', null, me)
    const id = await aCompany('Quayside Freight')
    await run('tag', id, sp)
    await run('untag', id, sp)
    await run('untag', id, sp)
    expect(await lines(id, sp, 'space.tagged')).toBe(1)
    expect(await lines(id, sp, 'space.untagged')).toBe(1)
  })

  it('writes a line exactly for each change of filing, over every short sequence', async () => {
    const ops = ['tag', 'untag'] as const
    const sequences: Array<Array<'tag' | 'untag'>> = [[]]
    for (let len = 1; len <= 4; len++)
      for (const prefix of sequences.filter((s) => s.length === len - 1))
        for (const op of ops) sequences.push([...prefix, op])
    expect(sequences).toHaveLength(31)

    const sp = await createSpaceRow('Harbour logistics', null, me)
    for (const seq of sequences) {
      const id = await aCompany(`Quayside ${seq.join(' ')}`)
      let filed = false
      let tags = 0
      let untags = 0
      for (const op of seq) {
        if (op === 'tag' && !filed) tags++
        if (op === 'untag' && filed) untags++
        filed = op === 'tag'
        await run(op, id, sp)
      }
      const label = seq.join(',') || '(none)'
      expect(await lines(id, sp, 'space.tagged'), label).toBe(tags)
      expect(await lines(id, sp, 'space.untagged'), label).toBe(untags)
      expect(await isFiled(id, sp), label).toBe(filed)
    }
  })
})
