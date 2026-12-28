import { describe, expect, it } from 'vitest'
import {
  commitOutcomeOf,
  commitRunLine,
  createKeysOf,
  foldMerged,
} from './commit'
import { applyDecision, planRows } from './plan'
import { tallySpaces } from './spaces'
import type { CollisionDecision, RowInput, RowPlan } from './plan'

const plan = (over: Partial<RowPlan> = {}): RowPlan => ({
  verdict: 'create',
  creator: 'resolveEntity',
  name: 'Acme',
  patch: {},
  identity: {},
  errors: [],
  skippedCells: [],
  ...over,
})

describe('folding merged rows', () => {
  it('fills blanks only, the survivor first and then the earlier folded row', () => {
    const folds = foldMerged([
      {
        rowNum: 3,
        plan: plan({
          verdict: 'merged',
          mergedInto: 1,
          patch: { a: 'third', c: 'third' },
        }),
      },
      {
        rowNum: 1,
        plan: plan({ patch: { a: 'first' }, identity: { domain: 'acme.com' } }),
      },
      {
        rowNum: 2,
        plan: plan({
          verdict: 'merged',
          mergedInto: 1,
          patch: { a: 'second', b: 'second' },
          identity: { linkedin: 'linkedin.com/company/acme' },
        }),
      },
      { rowNum: 4, plan: plan({ verdict: 'skip' }) },
    ])
    expect([...folds.keys()]).toEqual([1])
    const one = folds.get(1)
    expect(one?.folded).toEqual([2, 3])
    expect(one?.plan.patch).toEqual({ a: 'first', b: 'second', c: 'third' })
    expect(one?.plan.identity).toEqual({
      domain: 'acme.com',
      linkedin: 'linkedin.com/company/acme',
    })
  })

  it('carries a create only a folded row referenced', () => {
    const create = {
      to: 'create' as const,
      column: 2,
      attributeId: 'company',
      key: 'obj|name:ohmium',
      name: 'Ohmium',
      objectId: 'obj',
      creator: 'resolveEntity' as const,
      createName: 'Ohmium',
      identity: {},
    }
    const folds = foldMerged([
      { rowNum: 1, plan: plan() },
      {
        rowNum: 2,
        plan: plan({ verdict: 'merged', mergedInto: 1, references: [create] }),
      },
    ])
    const survivor = folds.get(1)?.plan
    expect(survivor && createKeysOf(survivor)).toEqual(['obj|name:ohmium'])
  })
})

describe('a row’s outcome', () => {
  it('names what the commit did, and what it did instead of the plan', () => {
    expect(
      commitOutcomeOf({ plan: plan(), entityId: null, error: null }),
    ).toEqual({ kind: 'pending' })
    expect(
      commitOutcomeOf({ plan: plan(), entityId: 'e1', error: null }),
    ).toEqual({
      kind: 'created',
      entityId: 'e1',
    })
    expect(
      commitOutcomeOf({
        plan: plan({ committedAs: 'attach' }),
        entityId: 'e1',
        error: null,
      }),
    ).toEqual({ kind: 'attached', entityId: 'e1' })
    expect(
      commitOutcomeOf({ plan: plan(), entityId: null, error: 'stage: no' }),
    ).toEqual({
      kind: 'failed',
      reason: 'stage: no',
    })
    expect(
      commitOutcomeOf({
        plan: plan({ verdict: 'merged', mergedInto: 4 }),
        entityId: 'e4',
        error: null,
      }),
    ).toEqual({ kind: 'folded', into: 4, entityId: 'e4' })
    expect(
      commitOutcomeOf({
        plan: plan({ verdict: 'skip' }),
        entityId: null,
        error: null,
      }),
    ).toEqual({
      kind: 'skipped',
      reason: 'both rows skipped by decision',
    })
  })

  it('writes a run line the batch page can find by its batch', () => {
    expect(
      commitRunLine('b1', {
        written: 0,
        attached: 0,
        failed: 0,
        unchanged: 46,
      }),
    ).toBe('batch b1 · 0 written · 0 attached · 0 failed · 46 unchanged')
  })
})

describe('a decided collision whose rows had merged silently', () => {
  const NAMES = ['Acme', 'Beta', 'Gamma']
  const DECISIONS: Array<CollisionDecision> = [
    'keep-first',
    'keep-second',
    'skip-both',
  ]
  /** Four rows on one domain, each with its own cell and its own space. */
  const inputs = (names: ReadonlyArray<string>): Array<RowInput> =>
    names.map((name, i) => ({
      rowNum: i + 1,
      read: {
        name,
        keys: { domain: 'acme.example' },
        patch: { [`cell-${i + 1}`]: `row ${i + 1}` },
        errors: [],
        skippedCells: [],
        refs: [],
        references: [],
        spaces: [`space-${i + 1}`],
      },
      identity: { domain: 'acme.example' },
      resolved: { verdict: 'create' },
    }))
  const everyNaming = (): Array<Array<string>> => {
    const out: Array<Array<string>> = []
    for (const a of NAMES)
      for (const b of NAMES)
        for (const c of NAMES) for (const d of NAMES) out.push([a, b, c, d])
    return out
  }

  it('lands every merged row on a record, whatever the names and the decision', () => {
    for (const names of everyNaming())
      for (const decision of DECISIONS) {
        const planned = planRows(inputs(names), 'resolveEntity', 0)
        const colliding = planned.find((r) => r.plan.verdict === 'collide')
        const decided = new Map(
          colliding
            ? applyDecision(planned, colliding.rowNum, decision).map((r) => [
                r.rowNum,
                r.plan,
              ])
            : [],
        )
        const rows = planned.map((r) => ({
          rowNum: r.rowNum,
          plan: decided.get(r.rowNum) ?? r.plan,
        }))
        const folds = foldMerged(rows)
        const landed = new Set(
          [...folds].flatMap(([rowNum, fold]) => [rowNum, ...fold.folded]),
        )
        const tally = tallySpaces(rows)
        const where = `${names.join(',')} · ${decision}`
        for (const row of rows) {
          // The preview counts a merged row as landing: the commit must too.
          if (row.plan.verdict === 'merged')
            expect(landed.has(row.rowNum), `row ${row.rowNum} · ${where}`).toBe(
              true,
            )
        }
        for (const [, fold] of folds)
          for (const n of fold.folded) {
            expect(fold.plan.patch[`cell-${n}`], where).toBe(`row ${n}`)
            expect(fold.plan.spaces, where).toContain(`space-${n}`)
          }
        // The preview's per-space count is the commit's filings.
        const filed = new Map<string, number>()
        for (const [, fold] of folds)
          for (const id of fold.plan.spaces ?? [])
            filed.set(id, (filed.get(id) ?? 0) + 1)
        expect(Object.fromEntries(tally.bySpace), where).toEqual(
          Object.fromEntries(filed),
        )
      }
  })

  it('folds a row merged into the losing row onto the kept row', () => {
    const planned = planRows(
      inputs(['Acme', 'Beta', 'Beta', 'Acme']),
      'resolveEntity',
      0,
    )
    const decided = new Map(
      applyDecision(planned, 1, 'keep-first').map((r) => [r.rowNum, r.plan]),
    )
    const folds = foldMerged(
      planned.map((r) => ({
        rowNum: r.rowNum,
        plan: decided.get(r.rowNum) ?? r.plan,
      })),
    )
    expect([...folds.keys()]).toEqual([1])
    expect(folds.get(1)?.folded).toEqual([2, 3, 4])
    expect(folds.get(1)?.plan.patch).toEqual({
      'cell-1': 'row 1',
      'cell-2': 'row 2',
      'cell-3': 'row 3',
      'cell-4': 'row 4',
    })
  })
})
