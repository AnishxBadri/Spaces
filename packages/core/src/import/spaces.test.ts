import { describe, expect, it } from 'vitest'
import { autoMap } from './mapping'
import { foldInto } from './commit'
import { planRows, readRow } from './plan'
import {
  countSpaceLabels,
  fitSpaceLabels,
  pickSpaceLabel,
  spacesOfRow,
  summarizeSpaceColumn,
  tallySpaces,
  withLabelPicks,
  withSpaceLabels,
} from './spaces'
import type { Mapping, MappingRegistry } from './mapping'
import type { RowPlan } from './plan'
import type { ImportSpace } from './spaces'

/**
 * A `spaces` column: the label fit against the live spaces, the auto-pick,
 * a row's filings and the preview's tally. No database.
 */

const SPACES: Array<ImportSpace> = [
  { id: 'fin', name: 'Fintech', parentId: null },
  { id: 'pay', name: 'Payments', parentId: 'fin' },
  { id: 'ai', name: 'AI', parentId: null },
  { id: 'ai-pay', name: 'Payments', parentId: 'ai' },
  { id: 'cli', name: 'Climate', parentId: null },
]

const registry: MappingRegistry = { attributes: [], identityKeys: ['domain'] }

describe('the label fit', () => {
  it('maps a name, case aside, and a full path written with / or ›', () => {
    expect(
      fitSpaceLabels(
        ['Fintech', ' climate ', 'Fintech / Payments', 'AI›Payments'],
        SPACES,
      ),
    ).toEqual({
      fintech: 'fin',
      climate: 'cli',
      'fintech / payments': 'pay',
      'ai›payments': 'ai-pay',
    })
  })

  it('maps a name two live spaces share, or none, to nothing', () => {
    expect(fitSpaceLabels(['Payments', 'Robotics'], SPACES)).toEqual({
      payments: null,
      robotics: null,
    })
  })

  it('splits a cell on commas and semicolons, once per distinct label', () => {
    expect(fitSpaceLabels(['Fintech; AI', 'fintech,  ', ''], SPACES)).toEqual({
      fintech: 'fin',
      ai: 'ai',
    })
  })

  it('fills every spaces column of a mapping from its own cells', () => {
    const mapping: Mapping = [
      { target: 'name' },
      { target: 'spaces', labels: {} },
    ]
    expect(
      withSpaceLabels(mapping, [{ cells: ['Acme', 'Climate; Mars'] }], SPACES),
    ).toEqual([
      { target: 'name' },
      { target: 'spaces', labels: { climate: 'cli', mars: null } },
    ])
  })

  it('counts a column whose every label maps, and names the label that does not', () => {
    expect(
      summarizeSpaceColumn(['Fintech', 'Fintech; Mars', ''], {
        fintech: 'fin',
        mars: null,
      }),
    ).toEqual({
      found: 1,
      total: 2,
      failures: [
        { row: 1, raw: 'Fintech; Mars', reason: '"Mars" matches no space' },
      ],
    })
  })
})

describe('the auto-pick', () => {
  const headers = ['Name', 'Sector', 'Industries', 'Market', 'Notes']

  it('maps sector-like headers to Spaces when the workspace has a space', () => {
    expect(autoMap(headers, registry, { spaces: true })).toEqual([
      { target: 'name' },
      { target: 'spaces', labels: {} },
      { target: 'spaces', labels: {} },
      { target: 'spaces', labels: {} },
      { target: 'ignore' },
    ])
  })

  it('leaves them ignored when it has none', () => {
    expect(autoMap(headers, registry).slice(1, 4)).toEqual([
      { target: 'ignore' },
      { target: 'ignore' },
      { target: 'ignore' },
    ])
  })
})

describe("a row's filings", () => {
  const mapping: Mapping = [
    { target: 'name' },
    {
      target: 'spaces',
      labels: { fintech: 'fin', payments: 'pay', mars: null },
    },
  ]

  it('files under every label that maps, and keeps the ones that do not', () => {
    expect(spacesOfRow(['Acme', 'Fintech; Payments; Mars'], mapping)).toEqual({
      spaces: ['fin', 'pay'],
      unmapped: ['mars'],
    })
  })

  it('lists the spaces on the plan, and a label that maps to nothing never fails the row', () => {
    const read = readRow(['Acme', 'Mars'], mapping, registry)
    const [planned] = planRows(
      [{ rowNum: 1, read, identity: {}, resolved: { verdict: 'create' } }],
      'resolveEntity',
      0,
    )
    expect(planned.plan.verdict).toBe('create')
    expect(planned.plan.spaces).toBeUndefined()
    expect(planned.plan.unmappedLabels).toEqual(['mars'])

    const both = readRow(['Acme', 'Fintech; Payments'], mapping, registry)
    expect(both.spaces).toEqual(['fin', 'pay'])
    expect(both.unmappedLabels).toBeUndefined()
  })
})

const plan = (over: Partial<RowPlan>): RowPlan => ({
  verdict: 'create',
  creator: 'resolveEntity',
  name: 'Acme',
  patch: {},
  identity: {},
  errors: [],
  skippedCells: [],
  ...over,
})

describe('the tally', () => {
  it('counts each landing record once per space, and the rows that match none', () => {
    const tally = tallySpaces([
      { rowNum: 1, plan: plan({ spaces: ['fin', 'pay'] }) },
      // Folds into row 1: one record, counted once.
      {
        rowNum: 2,
        plan: plan({ verdict: 'merged', mergedInto: 1, spaces: ['fin'] }),
      },
      { rowNum: 3, plan: plan({ verdict: 'attach', spaces: ['fin'] }) },
      { rowNum: 4, plan: plan({ unmappedLabels: ['mars'] }) },
      // Never lands: neither counted nor unmatched.
      {
        rowNum: 5,
        plan: plan({ verdict: 'no-land', spaces: ['fin'] }),
      },
    ])
    expect(Object.fromEntries(tally.bySpace)).toEqual({ fin: 2, pay: 1 })
    expect(tally.unmatched).toBe(1)
  })

  it("a folded row's spaces join its survivor's", () => {
    expect(
      foldInto(plan({ spaces: ['fin'] }), [plan({ spaces: ['pay', 'fin'] })])
        .spaces,
    ).toEqual(['fin', 'pay'])
  })
})

describe('the label panel', () => {
  it('lists each label once, case aside, in its first spelling, most rows first', () => {
    expect(
      countSpaceLabels([
        'fin-tech',
        'Fintech; Climate',
        'FINTECH',
        'Climate, climate',
        '',
        'Fin-Tech',
        'Robotics',
      ]),
    ).toEqual([
      { key: 'fin-tech', label: 'fin-tech', rows: 2 },
      { key: 'fintech', label: 'Fintech', rows: 2 },
      { key: 'climate', label: 'Climate', rows: 2 },
      { key: 'robotics', label: 'Robotics', rows: 1 },
    ])
  })

  it('counts three hundred distinct labels, every one', () => {
    const values = Array.from({ length: 300 }, (_, i) =>
      i % 2 === 0 ? `Sector ${String(i)}` : `Sector ${String(i)}; Shared`,
    )
    const counts = countSpaceLabels(values)
    expect(counts).toHaveLength(301)
    expect(counts[0]).toEqual({ key: 'shared', label: 'Shared', rows: 150 })
    expect(counts.at(-1)?.label).toBe('Sector 299')
  })

  it('a hand pick replaces the AI mark for that label only', () => {
    const picked = pickSpaceLabel(
      {
        target: 'spaces',
        labels: { fintech: 'fin', climate: 'cli', mars: null },
        proposed: { fintech: 0.9, climate: 0.85 },
      },
      'fintech',
      'pay',
    )
    expect(picked).toEqual({
      target: 'spaces',
      labels: { fintech: 'pay', climate: 'cli', mars: null },
      proposed: { climate: 0.85 },
    })
    expect(pickSpaceLabel(picked, 'climate', null)).toEqual({
      target: 'spaces',
      labels: { fintech: 'pay', climate: null, mars: null },
    })
  })

  it('ignores a label the column does not hold', () => {
    const t = { target: 'spaces' as const, labels: { mars: null } }
    expect(pickSpaceLabel(t, 'venus', 'fin')).toBe(t)
  })

  it('lays in only confident picks, and only over labels that matched nothing', () => {
    expect(
      withLabelPicks(
        {
          target: 'spaces',
          labels: { fintech: 'fin', fin_tech: null, mars: null, venus: null },
        },
        {
          fintech: { spaceId: 'pay', confidence: 0.99 },
          fin_tech: { spaceId: 'fin', confidence: 0.8 },
          mars: { spaceId: 'cli', confidence: 0.79 },
          pluto: { spaceId: 'cli', confidence: 0.95 },
        },
      ),
    ).toEqual({
      target: 'spaces',
      labels: { fintech: 'fin', fin_tech: 'fin', mars: null, venus: null },
      proposed: { fin_tech: 0.8 },
    })
  })
})

describe('a space whose name holds a separator', () => {
  const AWKWARD: Array<ImportSpace> = [
    { id: 'food', name: 'Food, Beverage', parentId: null },
    { id: 'tech', name: 'Tech', parentId: null },
    { id: 'aiml', name: 'AI / ML', parentId: 'tech' },
    { id: 'semi', name: 'Chips; Fabs', parentId: 'tech' },
    { id: 'fin', name: 'Fintech', parentId: null },
    { id: 'pay', name: 'Payments', parentId: 'fin' },
    { id: 'tech-pay', name: 'Payments', parentId: 'tech' },
  ]
  const column = (cells: Array<string>): Mapping => [
    { target: 'spaces', labels: fitSpaceLabels(cells, AWKWARD) },
  ]

  it('is named by a cell that spells its name, comma and all', () => {
    const cells = ['Food, Beverage', 'AI / ML', 'Tech / AI / ML', 'chips; fabs']
    const mapping = column(cells)
    expect(cells.map((c) => spacesOfRow([c], mapping))).toEqual([
      { spaces: ['food'], unmapped: [] },
      { spaces: ['aiml'], unmapped: [] },
      { spaces: ['aiml'], unmapped: [] },
      { spaces: ['semi'], unmapped: [] },
    ])
  })

  it('still splits a cell that names no space whole', () => {
    const mapping = column(['Fintech, Tech', 'Food, Mars'])
    expect(spacesOfRow(['Fintech, Tech'], mapping)).toEqual({
      spaces: ['fin', 'tech'],
      unmapped: [],
    })
    expect(spacesOfRow(['Food, Mars'], mapping)).toEqual({
      spaces: [],
      unmapped: ['food', 'mars'],
    })
  })

  it('every live space can be named: by its name when no other shares it, and by its path', () => {
    const byId = new Map(AWKWARD.map((s) => [s.id, s]))
    const pathOf = (s: ImportSpace): string =>
      s.parentId === null
        ? s.name
        : `${pathOf(byId.get(s.parentId) ?? s)} / ${s.name}`
    for (const s of AWKWARD) {
      const shared = AWKWARD.filter((o) => o.name === s.name).length > 1
      const spellings = shared ? [pathOf(s)] : [s.name, pathOf(s)]
      for (const cell of spellings) {
        const mapping = column([cell])
        const target = mapping[0]
        if (target.target !== 'spaces') throw new Error('not a spaces column')
        expect(spacesOfRow([cell], mapping), cell).toEqual({
          spaces: [s.id],
          unmapped: [],
        })
        // The panel and the head count read the cell the way the row does.
        expect(
          countSpaceLabels([cell], target.labels).map((l) => l.key),
          cell,
        ).toEqual(Object.keys(target.labels))
        expect(summarizeSpaceColumn([cell], target.labels), cell).toEqual({
          found: 1,
          total: 1,
          failures: [],
        })
      }
    }
  })
})
