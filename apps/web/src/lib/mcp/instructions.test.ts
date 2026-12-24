import { describe, expect, it } from 'vitest'
import {
  INSTRUCTIONS_MAP_BUDGET,
  INSTRUCTIONS_MAP_DEPTH,
  INSTRUCTIONS_MAX,
  NAMED_TOOLS,
  serverInstructions,
} from './instructions'
import { spaceOutline } from './space-map'
import type { MapSpace } from './space-map'
import { toolRegistry } from './registry'

/**
 * The note a connecting assistant is handed, without a database: its parts
 * in order, the map folded as `list_spaces` folds it, a sensitive space by
 * name alone, the ceiling, and rules that name only the token's tools.
 */

const ALL = toolRegistry.tools.map((t) => t.name)
const READS = toolRegistry.tools
  .filter((t) => t.writes === null)
  .map((t) => t.name)

const space = (
  id: string,
  parentId: string | null,
  extra: Partial<MapSpace> = {},
): MapSpace => ({
  id: `id-${id}`,
  name: id,
  parentId: parentId === null ? null : `id-${parentId}`,
  companies: 0,
  criteria: 'Some criteria that never shows',
  sensitive: false,
  ...extra,
})

const brief = (spaces: ReadonlyArray<MapSpace>) =>
  spaceOutline(spaces, {
    depth: INSTRUCTIONS_MAP_DEPTH,
    budget: INSTRUCTIONS_MAP_BUDGET,
    brief: true,
  })

/** A tree the size of a busy fund: 30 markets of 25 subspaces, three deep. */
function bigTree(): Array<MapSpace> {
  const out: Array<MapSpace> = []
  for (let a = 0; a < 30; a++) {
    const top = `Market ${String(a).padStart(2, '0')} and its long descriptive name`
    out.push(space(top, null, { companies: 400 + a }))
    for (let b = 0; b < 25; b++) {
      const mid = `${top} / segment ${String(b)}`
      out.push(space(mid, top, { companies: b }))
      for (let c = 0; c < 4; c++)
        out.push(space(`${mid} / niche ${String(c)}`, mid, { companies: 1 }))
    }
  }
  return out
}

/** Every snake_case word the note prints that the registry knows as a tool. */
const toolsNamed = (text: string) =>
  ALL.filter((name) => new RegExp(`\\b${name}\\b`).test(text))

describe('serverInstructions', () => {
  it('writes the four parts in order: what Spaces is, the fund, the map, how to work', () => {
    const map = brief([
      space('Energy', null, { companies: 12 }),
      space('Storage', 'Energy', { companies: 3 }),
      space('Defence', null, { companies: 1 }),
    ])
    const text = serverInstructions({
      mandateHead: 'Stages: Seed, Series A. Geos: India. Check ₹80L–₹2Cr.',
      outline: map.outline,
      tools: ALL,
    })
    const at = (needle: string) => {
      const i = text.indexOf(needle)
      expect(i, needle).toBeGreaterThanOrEqual(0)
      return i
    }
    const about = at('Spaces is this fund’s deal-management system')
    const fund = at(
      'The fund’s mandate: Stages: Seed, Series A. Geos: India. Check ₹80L–₹2Cr.',
    )
    const tree = at('Defence · 1 company\nEnergy · 12 companies\n  Storage · 3')
    const work = at('How to work:')
    expect(about).toBeLessThan(fund)
    expect(fund).toBeLessThan(tree)
    expect(tree).toBeLessThan(work)
    for (const rule of [
      'Start from list_spaces or search_records.',
      'Read one record with get_context; it is ranked, trimmed and cited.',
      'Counts and money come from query_records and the portfolio tools (portfolio_summary, holding_detail), never from an estimate.',
      'Pass a name wherever an id is asked for.',
      'A task (create_task) and a note (write_note) are written at once; a note is born visible to this token’s owner alone, who shares it.',
      'Every other change is proposed with propose_suggestion and waits for a person in Review; none of it is written until they accept.',
      'Memory is offered with propose_memory, never written.',
      'Say so to the user.',
      'Cite the refs a tool returned.',
    ])
      at(rule)
    // No ids and no criteria: a name works wherever an id does.
    expect(text).not.toContain('id-Energy')
    expect(text).not.toContain('Some criteria')
  })

  it('shows a sensitive space by its name alone, with no count', () => {
    const map = brief([
      space('Energy', null, { companies: 12 }),
      space('Covert', null, { companies: 7, sensitive: true }),
    ])
    const text = serverInstructions({
      mandateHead: null,
      outline: map.outline,
      tools: ALL,
    })
    expect(text).toMatch(/^Covert$/m)
    expect(text).not.toMatch(/Covert ·/)
    expect(text).not.toContain('7 companies')
  })

  it('sends parts 1, 2 and 4 for a workspace with no spaces, and no fund line without a readable mandate', () => {
    const empty = brief([])
    expect(empty.shown).toBe(0)
    const text = serverInstructions({
      mandateHead: 'Stages: Seed.',
      outline: null,
      tools: ALL,
    })
    expect(text).toContain('The fund’s mandate: Stages: Seed.')
    expect(text).not.toContain('The map:')
    expect(text).toContain('How to work:')
    const unread = serverInstructions({
      mandateHead: null,
      outline: null,
      tools: ALL,
    })
    expect(unread).not.toContain('mandate')
  })

  it('stays within the ceiling on a big tree, with the map folded as list_spaces folds it', () => {
    const map = brief(bigTree())
    expect(map.folded).toBe(true)
    expect(map.outline.length).toBeLessThanOrEqual(INSTRUCTIONS_MAP_BUDGET)
    const text = serverInstructions({
      mandateHead:
        'Stages: Pre-seed, Seed, Series A, Series B. Geos: India, SEA, Middle East, Europe. Check ₹80L–₹20Cr.',
      outline: map.outline,
      tools: ALL,
    })
    expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX)
    expect(text).toContain(map.outline)
    expect(text).toMatch(/\d+ more (under|in top-level)/)
  })

  it('names only tools in the token’s table: no write rule for a read-only token', () => {
    const writer = serverInstructions({
      mandateHead: null,
      outline: null,
      tools: ALL,
    })
    const reader = serverInstructions({
      mandateHead: null,
      outline: null,
      tools: READS,
    })
    expect(toolsNamed(writer)).toContain('propose_suggestion')
    expect(toolsNamed(reader)).not.toContain('propose_suggestion')
    expect(reader).not.toContain('Review')
    for (const name of toolsNamed(reader)) expect(READS).toContain(name)
    for (const name of toolsNamed(writer)) expect(ALL).toContain(name)
    // Every tool a rule can name is one the registry has.
    for (const name of NAMED_TOOLS) expect(ALL).toContain(name)
    const bare = serverInstructions({
      mandateHead: null,
      outline: null,
      tools: ['get_record'],
    })
    expect(toolsNamed(bare)).toEqual([])
    expect(bare).toContain('Cite the refs a tool returned.')
  })

  const note = (tools: ReadonlyArray<string>) =>
    serverInstructions({ mandateHead: null, outline: null, tools })

  it('tells a full token a task and a note are written at once, the note for its owner alone', () => {
    const text = note(ALL)
    expect(toolsNamed(text)).toEqual(
      expect.arrayContaining(['create_task', 'write_note']),
    )
    expect(text).toContain('written at once')
    expect(text).toContain('this token’s owner alone')
    expect(text).toContain('Every other change is proposed')
    expect(text).not.toContain('nothing is written')
    expect(text).not.toContain('reads only')
  })

  it('tells a token with proposals and no direct write that changes wait, with no "other"', () => {
    const tools = ALL.filter((t) => t !== 'create_task' && t !== 'write_note')
    const text = note(tools)
    expect(text).toContain(
      '- Changes are proposed with propose_suggestion and wait for a person in Review; none of it is written until they accept. Memory is offered with propose_memory, never written. Say so to the user.',
    )
    expect(text).not.toContain('other change')
    expect(text).not.toContain('written at once')
    for (const name of toolsNamed(text)) expect(tools).toContain(name)
  })

  it('names only the direct write a token has', () => {
    const tasks = note([...READS, 'create_task'])
    expect(tasks).toContain('- A task (create_task) is written at once.')
    expect(tasks).not.toContain('note (write_note)')
    expect(tasks).not.toContain('Review')
    expect(tasks).not.toContain('reads only')
    const notes = note([...READS, 'write_note', 'propose_suggestion'])
    expect(notes).toContain(
      '- A note (write_note) is written at once; it is born visible to this token’s owner alone, who shares it.',
    )
    expect(notes).toContain('- Every other change is proposed')
    expect(toolsNamed(notes)).not.toContain('create_task')
  })

  it('tells a read-only token it writes and proposes nothing', () => {
    const text = note(READS)
    expect(text).toContain(
      '- This token reads only: it writes nothing and proposes nothing.',
    )
    expect(text).not.toContain('written at once')
    expect(text).not.toContain('Say so to the user.')
  })
})
