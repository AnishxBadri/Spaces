import { describe, expect, it } from 'vitest'
import { resolveLanding } from './landing'
import type { RowPlan } from '@spaces/db/schema/import'

const row = (
  rowNum: number,
  verdict: RowPlan['verdict'],
  mergedInto?: number,
): { rowNum: number; plan: RowPlan } => {
  const plan: RowPlan = {
    verdict,
    creator: 'resolveEntity',
    name: `row ${rowNum}`,
    patch: {},
    identity: {},
    errors: [],
    skippedCells: [],
  }
  if (mergedInto !== undefined) plan.mergedInto = mergedInto
  return { rowNum, plan }
}

describe('resolveLanding', () => {
  it('carries a landing row by itself and a merged row by its chain end', () => {
    const out = resolveLanding([
      row(1, 'create'),
      row(2, 'merged', 1),
      row(3, 'merged', 2),
      row(4, 'merged', 3),
      row(5, 'attach'),
    ])
    expect(Object.fromEntries(out)).toEqual({ 1: 1, 2: 1, 3: 1, 4: 1, 5: 5 })
  })

  it('leaves out a row nothing writes', () => {
    const out = resolveLanding([
      row(1, 'skip'),
      row(2, 'merged', 1),
      row(3, 'merged', 9),
      row(4, 'merged', 5),
      row(5, 'merged', 4),
      row(6, 'merged'),
      row(7, 'collide'),
      row(8, 'merged', 8),
    ])
    expect(out.size).toBe(0)
  })
})
