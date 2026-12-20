import { describe, expect, it } from 'vitest'
import { autoMap } from './mapping'
import { foldInto } from './commit'
import { planRows, readRow } from './plan'
import {
  fitSpaceLabels,
  spacesOfRow,
  summarizeSpaceColumn,
  tallySpaces,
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
