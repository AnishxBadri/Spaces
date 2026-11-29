import { describe, expect, it } from 'vitest'
import { rulerCells } from './ruler'

/**
 * `today` is Thursday 26 November 2026, as on the drawn board: the first
 * day cell is Friday the 27th, Monday the 30th is the first Monday, and the
 * 34th day after today, Wednesday 30 December, is the last cell before Later.
 */
const TODAY = '2026-11-26'
const ME = 'me'

const task = (id: string, dueDate: string | null, assigneeId = ME) => ({
  id,
  dueDate,
  assigneeId,
})

describe('rulerCells', () => {
  it('puts each task in its cell, sets three squares then one and a count, and hollows only others’ tasks', () => {
    const cells = rulerCells(
      [
        task('late-1', '2026-11-20'),
        task('late-2', '2026-11-25', 'kavya'),
        task('now', TODAY),
        task('mon-mine', '2026-11-30'),
        task('mon-theirs', '2026-11-30', 'kavya'),
        task('dec-1', '2026-12-01', 'kavya'),
        ...['a', 'b', 'c', 'd', 'e'].map((k) =>
          task(`dec-2-${k}`, '2026-12-02'),
        ),
        ...['a', 'b', 'c', 'd'].map((k) =>
          task(`dec-3-${k}`, '2026-12-03', 'kavya'),
        ),
        task('last', '2026-12-30'),
        task('later', '2026-12-31'),
        task('undated', null),
      ],
      TODAY,
      ME,
    )
    const at = (key: string) => {
      const cell = cells.find((c) => c.key === key)
      if (cell === undefined) throw new Error(`no cell ${key}`)
      return cell
    }

    // Overdue, Today, 34 days, Later, No date, in that order.
    expect(cells).toHaveLength(38)
    expect(cells.map((c) => c.key).slice(0, 3)).toEqual([
      'overdue',
      'today',
      '2026-11-27',
    ])
    expect(cells.map((c) => c.key).slice(-3)).toEqual([
      '2026-12-30',
      'later',
      'nodate',
    ])

    // Which cell a task falls in, and the tone its square takes.
    expect(at('overdue')).toMatchObject({
      ids: ['late-1', 'late-2'],
      tone: 'late',
    })
    expect(at('today')).toMatchObject({ ids: ['now'], tone: 'today' })
    expect(at('2026-12-30').ids).toEqual(['last'])
    expect(at('later').ids).toEqual(['later'])
    expect(at('nodate').ids).toEqual(['undated'])

    // The day labels: a Monday, and the first of a month prints its month.
    expect(at('2026-11-30')).toMatchObject({ label: '30', monday: true })
    expect(at('2026-11-28')).toMatchObject({ weekend: true, monday: false })
    expect(at('2026-12-01')).toMatchObject({ label: 'DEC', monthStart: true })
    expect(at('2026-11-30').tip).toBe('Mon 30 Nov · 2 tasks')

    // Up to three side by side, the reader's own first and solid.
    expect(at('2026-11-30')).toMatchObject({
      count: null,
      marks: [
        { ids: ['mon-mine'], hollow: false },
        { ids: ['mon-theirs'], hollow: true },
      ],
    })
    expect(at('overdue').marks.map((m) => m.hollow)).toEqual([false, true])

    // Five on one day fold into one solid square and `5`.
    expect(at('2026-12-02')).toMatchObject({
      count: 5,
      marks: [
        {
          ids: ['dec-2-a', 'dec-2-b', 'dec-2-c', 'dec-2-d', 'dec-2-e'],
          hollow: false,
        },
      ],
    })
    // Four, none of them the reader's: the one square is hollow.
    expect(at('2026-12-03')).toMatchObject({
      count: 4,
      marks: [{ hollow: true }],
    })

    // Overdue holds seven before it counts.
    const late = (n: number) =>
      rulerCells(
        Array.from({ length: n }, (_, i) =>
          task(`l${String(i)}`, '2026-11-01'),
        ),
        TODAY,
        ME,
      ).at(0)
    expect(late(7)).toMatchObject({ count: null })
    expect(late(7)?.marks).toHaveLength(7)
    expect(late(8)).toMatchObject({ count: 8 })

    // A narrower folder shows fewer days, and Later takes the rest.
    const narrow = rulerCells([task('mon', '2026-11-30')], TODAY, ME, 3)
    expect(narrow).toHaveLength(7)
    expect(narrow.find((c) => c.key === 'later')?.ids).toEqual(['mon'])
  })
})
