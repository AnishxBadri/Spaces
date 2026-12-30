import { describe, expect, it } from 'vitest'
import { ratioText, reportLines, scoreOf } from './score'
import type { CompanyResult, EvalReport } from './score'

/**
 * The eval's arithmetic on hand-made answers: recall counts pins among the
 * candidates, agreement counts both ways, and each is split by root.
 */

const roots: Record<string, string> = {
  a1: 'a',
  a2: 'a',
  a: 'a',
  b1: 'b',
}
const rootOf = (id: string) => roots[id] ?? null

const asked = (
  pins: Array<string>,
  candidates: Array<string>,
  placed: Array<string>,
): CompanyResult => ({
  kind: 'asked',
  companyId: `c-${pins.join('-')}`,
  name: 'Invented Co',
  pins,
  candidates,
  placed: placed.map((spaceId) => ({ spaceId, strength: 'does' })),
})

describe('scoreOf', () => {
  it('counts recall over pins and agreement both ways, a parent never standing for its child', () => {
    const { all, byRoot } = scoreOf(
      [
        // Pinned a1; shortlisted a1 and b1; would place a1 and b1.
        asked(['a1'], ['a1', 'b1'], ['a1', 'b1']),
        // Pinned a2 and b1; shortlisted the parent a only; would place a.
        asked(['a2', 'b1'], ['a'], ['a']),
        { kind: 'nothing_to_read', companyId: 'x', name: 'Skipped Co' },
        { kind: 'not_asked', companyId: 'y', name: 'Failed Co', why: 'no' },
      ],
      rootOf,
    )
    expect(all).toEqual({
      recall: { hit: 1, of: 3 },
      pinsPlaced: { hit: 1, of: 3 },
      placementsPinned: { hit: 1, of: 3 },
    })
    expect(byRoot).toEqual([
      {
        rootId: 'a',
        score: {
          recall: { hit: 1, of: 2 },
          pinsPlaced: { hit: 1, of: 2 },
          placementsPinned: { hit: 1, of: 2 },
        },
      },
      {
        rootId: 'b',
        score: {
          recall: { hit: 0, of: 1 },
          pinsPlaced: { hit: 0, of: 1 },
          placementsPinned: { hit: 0, of: 1 },
        },
      },
    ])
  })

  it('writes a ratio with its percent, and an empty one bare', () => {
    expect(ratioText({ hit: 2, of: 3 })).toBe('2/3 (67%)')
    expect(ratioText({ hit: 0, of: 0 })).toBe('0/0')
  })
})

describe('reportLines', () => {
  const report: EvalReport = {
    results: [
      asked(['a1'], ['a1'], ['a1']),
      { kind: 'nothing_to_read', companyId: 'x', name: 'Skipped Co' },
    ],
    spaces: new Map([
      ['a', { name: 'Space Alpha', rootId: 'a' }],
      ['a1', { name: 'Space Alpha One', rootId: 'a' }],
    ]),
    usage: { calls: 2, tokensIn: 80, tokensOut: 10, tokensCached: 0 },
  }
  const heading = { database: 'postgresql://db/x', model: 'mock/model' }

  it('names each company and space unless quiet', () => {
    const loud = reportLines(report, { quiet: false, heading }).join('\n')
    expect(loud).toContain(
      'Invented Co: pinned Space Alpha One · shortlisted Space Alpha One · would place Space Alpha One (does)',
    )
    expect(loud).toContain('Skipped Co: nothing to read, skipped')
    expect(loud).toContain('  Space Alpha: recall 1/1 (100%)')

    const quiet = reportLines(report, { quiet: true, heading }).join('\n')
    for (const name of ['Invented Co', 'Skipped Co', 'Space Alpha'])
      expect(quiet).not.toContain(name)
    expect(quiet).toContain('  root 1: recall 1/1 (100%)')
    expect(quiet).toContain(
      'Companies: 1 asked · 1 skipped for nothing to read · 0 not asked',
    )
    expect(quiet).toContain(
      'Usage: 2 calls · 80 tokens in (0 cached) · 10 out · no ai_usage row written',
    )
  })
})
