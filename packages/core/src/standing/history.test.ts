import { describe, expect, it } from 'vitest'
import { historyRows } from './history'
import type { HistoryLine } from './history'

const at = (iso: string) => new Date(iso)

const line = (
  id: string,
  from: string,
  to: string | null,
  author: string | null = 'Priya',
  endedBy: string | null = to === null ? null : 'Priya',
): HistoryLine => ({
  id,
  text: `Wording ${id}`,
  author,
  endedBy,
  createdAt: at(from),
  endedAt: to === null ? null : at(to),
})

describe('historyRows', () => {
  it('lists each wording newest first, with no gap where one replaced the next', () => {
    const rows = historyRows([
      line('c', '2026-11-12T10:00:00Z', null),
      line('b', '2026-09-04T10:00:00Z', '2026-11-12T10:00:00Z'),
      line('a', '2026-06-01T10:00:00Z', '2026-09-04T10:00:00Z', null),
    ])
    expect(rows).toEqual([
      {
        kind: 'wording',
        id: 'c',
        text: 'Wording c',
        author: 'Priya',
        from: '2026-11-12T10:00:00.000Z',
        to: null,
      },
      {
        kind: 'wording',
        id: 'b',
        text: 'Wording b',
        author: 'Priya',
        from: '2026-09-04T10:00:00.000Z',
        to: '2026-11-12T10:00:00.000Z',
      },
      {
        kind: 'wording',
        id: 'a',
        text: 'Wording a',
        author: null,
        from: '2026-06-01T10:00:00.000Z',
        to: '2026-09-04T10:00:00.000Z',
      },
    ])
  })

  it('puts a gap between a cleared wording and the next one, naming who cleared it', () => {
    const rows = historyRows([
      line('b', '2026-11-12T10:00:00Z', null),
      line('a', '2026-09-04T10:00:00Z', '2026-10-01T10:00:00Z', 'Priya', 'Bo'),
    ])
    expect(rows.map((r) => r.kind)).toEqual(['wording', 'gap', 'wording'])
    expect(rows.at(1)).toEqual({
      kind: 'gap',
      author: 'Bo',
      from: '2026-10-01T10:00:00.000Z',
      to: '2026-11-12T10:00:00.000Z',
    })
  })

  it('leaves no row for a clear with nothing after it, and none for no lines', () => {
    expect(
      historyRows([
        line('a', '2026-09-04T10:00:00Z', '2026-10-01T10:00:00Z'),
      ]).map((r) => r.kind),
    ).toEqual(['wording'])
    expect(historyRows([])).toEqual([])
  })
})
