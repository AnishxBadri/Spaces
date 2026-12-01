import { describe, expect, it } from 'vitest'
import { notesTray } from './tray'

/**
 * The tray always holds four leaves: the reader's stars lead, newest star
 * first, recent notes fill what is left, and past four stars the rest wait
 * behind `Show all`.
 */

/** Twelve notes, note 0 edited last; `starred` maps a note to the day it was starred. */
function rows(starred: Record<number, string> = {}) {
  return Array.from({ length: 12 }, (_, i) => ({
    id: `n${i}`,
    updatedAt: `2026-11-${String(30 - i).padStart(2, '0')}T10:00:00.000Z`,
    starredAt: starred[i] ?? null,
  }))
}

const ids = (list: ReadonlyArray<{ id: string }>) => list.map((r) => r.id)

describe('the Notes tray', () => {
  it('holds the four most recently edited notes when nothing is starred', () => {
    // In the order a title sort hands them, not by edit.
    const tray = notesTray([...rows()].reverse())
    expect(tray?.band).toBe('recent')
    expect(tray?.starred).toBe(0)
    expect(ids(tray?.leaves ?? [])).toEqual(['n0', 'n1', 'n2', 'n3'])
    expect(tray?.more).toEqual([])
  })

  it('leads on two stars, newest first, and fills two slots with recent notes', () => {
    const tray = notesTray(
      rows({ 7: '2026-12-01T09:00:00.000Z', 9: '2026-12-02T09:00:00.000Z' }),
    )
    expect(tray?.band).toBe('starred')
    expect(tray?.starred).toBe(2)
    expect(ids(tray?.leaves ?? [])).toEqual(['n9', 'n7', 'n0', 'n1'])
    expect(tray?.more).toEqual([])
  })

  it('shows four of nine stars and keeps the other five behind Show all', () => {
    const starred: Record<number, string> = {}
    for (let i = 0; i < 9; i++)
      starred[i] = `2026-12-01T${String(10 + i).padStart(2, '0')}:00:00.000Z`
    const tray = notesTray(rows(starred))
    expect(tray?.band).toBe('starred')
    expect(tray?.starred).toBe(9)
    expect(ids(tray?.leaves ?? [])).toEqual(['n8', 'n7', 'n6', 'n5'])
    // No recent note fills a row of stars.
    expect(ids(tray?.more ?? [])).toEqual(['n4', 'n3', 'n2', 'n1', 'n0'])
  })
})
