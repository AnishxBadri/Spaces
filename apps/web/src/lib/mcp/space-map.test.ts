import { describe, expect, it } from 'vitest'
import { spaceOutline } from './space-map'
import type { MapSpace } from './space-map'

/**
 * The outline's rules without a database: indent and order, the line each
 * space gets, and how depth and budget fold the tree so every hidden space
 * is counted on one line that names a shown space.
 */

const s = (
  id: string,
  parentId: string | null,
  extra: Partial<MapSpace> = {},
): MapSpace => ({
  id,
  name: id,
  parentId,
  companies: 0,
  criteria: null,
  sensitive: false,
  ...extra,
})

/** Shown plus every fold line's count is everything handed in. */
const accounted = (outline: string) =>
  [...outline.matchAll(/^\s*(\d+) more (?:under|in top-level)/gm)].reduce(
    (sum, m) => sum + Number(m[1]),
    0,
  )

describe('spaceOutline', () => {
  it('prints one line per space, indented by level and ordered by name, folding levels past depth', () => {
    const map = spaceOutline(
      [
        s('Energy', null, {
          companies: 41,
          criteria: '\nGeneration, storage and grid\nsecond line',
        }),
        s('Storage', 'Energy', { companies: 1 }),
        s('Grid', 'Energy'),
        s('Cells', 'Storage'),
        s('Packs', 'Storage'),
        s('Anodes', 'Cells'),
        s('Bio', null),
      ],
      { depth: 2, budget: 4000 },
    )
    expect(map.outline).toBe(
      [
        'Bio · 0 companies · Bio',
        'Energy · 41 companies · Energy · Generation, storage and grid',
        '  Grid · 0 companies · Grid',
        '  Storage · 1 company · Storage',
        '    3 more under Storage',
      ].join('\n'),
    )
    expect(map).toMatchObject({ shown: 4, total: 7, folded: true })
  })

  it('cuts the criteria to 120 characters and names a sensitive space and nothing more', () => {
    const map = spaceOutline(
      [
        s('Open', null, { companies: 3, criteria: 'x'.repeat(200) }),
        s('Secret', null, {
          companies: 9,
          criteria: 'Hidden thesis',
          sensitive: true,
        }),
      ],
      { depth: 2, budget: 4000 },
    )
    const [open, secret] = map.outline.split('\n')
    expect(open).toBe(`Open · 3 companies · Open · ${'x'.repeat(119)}…`)
    expect(secret).toBe('Secret · Secret · sensitive')
    expect(map.reveals).toEqual(['Open'])
  })

  it('past the budget folds the deepest level first, then the last children of the widest top-level space', () => {
    const rows = [
      s('A', null),
      ...['a1', 'a2', 'a3', 'a4'].map((id) => s(id, 'A')),
      s('a1x', 'a1'),
      s('B', null),
      s('b1', 'B'),
    ]
    const full = spaceOutline(rows, { depth: 3, budget: 20_000 })
    expect(full.folded).toBe(false)

    // Room for everything but the third level.
    const third = spaceOutline(rows, {
      depth: 3,
      budget: full.outline.length - 1,
    })
    expect(third.outline).toContain('    1 more under a1')
    expect(third.outline).toContain('  a4 · ')
    expect(third.shown).toBe(7)

    // Less room: A, the widest, gives up its last children first.
    const tight = spaceOutline(rows, { depth: 3, budget: 150 })
    const lines = tight.outline.split('\n')
    expect(lines.at(0)).toMatch(/^A · /)
    expect(lines).toContain('B · 0 companies · B')
    expect(tight.outline).toMatch(/^ {2}\d more under A$/m)
    expect(tight.outline.length).toBeLessThanOrEqual(150)
    expect(tight.shown + accounted(tight.outline)).toBe(rows.length)
  })

  it('keeps every top-level space while the budget holds them, and folds the last ones when it does not', () => {
    const rows = Array.from({ length: 40 }, (_, i) =>
      s(`Top${String(i).padStart(2, '0')}`, null, { companies: i }),
    ).flatMap((top) => [top, s(`${top.id}-child`, top.id)])
    const wide = spaceOutline(rows, { depth: 2, budget: 2500 })
    expect(wide.outline.split('\n').filter((l) => /^Top/.test(l))).toHaveLength(
      40,
    )
    expect(wide.outline).toContain('  1 more under Top39')
    expect(wide.shown + accounted(wide.outline)).toBe(rows.length)

    const narrow = spaceOutline(rows, { depth: 2, budget: 500 })
    expect(narrow.outline.length).toBeLessThanOrEqual(500)
    expect(narrow.outline).toMatch(
      /^\d+ more in top-level spaces not shown \(raise budget\)$/m,
    )
    expect(narrow.outline.split('\n').at(0)).toMatch(/^Top00 · /)
    expect(narrow.shown + accounted(narrow.outline)).toBe(rows.length)
  })

  it('names a real shown space with the right count on every folded line', () => {
    const rows = [
      s('Root', null),
      ...Array.from({ length: 30 }, (_, i) => s(`k${String(i)}`, 'Root')),
      ...Array.from({ length: 30 }, (_, i) => s(`g${String(i)}`, 'k0')),
    ]
    const map = spaceOutline(rows, { depth: 6, budget: 600 })
    const shownNames = new Set(
      map.outline
        .split('\n')
        .filter((l) => !/ more under /.test(l))
        .map((l) => l.trim().split(' · ')[0]),
    )
    const below = (id: string): number =>
      rows
        .filter((r) => r.parentId === id)
        .reduce((n, r) => n + 1 + below(r.id), 0)
    for (const m of map.outline.matchAll(/^(\s*)(\d+) more under (.+)$/gm)) {
      const name = m[3]
      expect(shownNames.has(name), name).toBe(true)
      const hidden = rows
        .filter((r) => r.parentId === name && !shownNames.has(r.id))
        .reduce((n, r) => n + 1 + below(r.id), 0)
      expect(Number(m[2]), name).toBe(hidden)
    }
    expect(map.shown + accounted(map.outline)).toBe(rows.length)
    expect(map.folded).toBe(true)
  })
})
