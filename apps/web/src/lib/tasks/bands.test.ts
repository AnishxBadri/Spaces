import { describe, expect, it } from 'vitest'
import { closedLane, doneBands, dueLane, lateLabel, openBands } from './bands'

/**
 * Open is ranked by how soon each task falls due, on the reader's days:
 * `today` here is Thursday 26 November 2026, so this week runs to Sunday
 * the 29th and next week is Monday 30 November to Sunday 6 December.
 */
const TODAY = '2026-11-26'

const open = (content: string, dueDate: string | null) => ({ content, dueDate })

describe('openBands', () => {
  it('bands overdue, today, this week, next week, a month and no date, in that order', () => {
    const bands = openBands(
      [
        open('Undated', null),
        open('Revisit Vidyut', '2026-12-17'),
        open('Second call', '2026-11-30'),
        open('Intro Zoya', '2026-11-28'),
        open('Decide on Anant', TODAY),
        open('Send Trishul a counter', '2026-11-20'),
        open('Chase the SAFE', '2026-11-25'),
        open('Close the year', '2027-01-08'),
      ],
      TODAY,
    )
    expect(bands.map((b) => [b.label, b.rows.map((r) => r.content)])).toEqual([
      ['Overdue', ['Send Trishul a counter', 'Chase the SAFE']],
      ['Today', ['Decide on Anant']],
      ['This week', ['Intro Zoya']],
      ['Next week', ['Second call']],
      ['December', ['Revisit Vidyut']],
      ['January 2027', ['Close the year']],
      ['No date', ['Undated']],
    ])
    // `Overdue` is the one band whose label is crimson.
    expect(bands.filter((b) => b.late).map((b) => b.label)).toEqual(['Overdue'])
  })

  it('leaves an empty band out', () => {
    expect(
      openBands([open('Revisit Vidyut', '2026-12-17')], TODAY).map(
        (b) => b.key,
      ),
    ).toEqual(['2026-12'])
  })

  it('ends this week on Sunday and next week on the Sunday after', () => {
    const keys = (due: string) => openBands([open('x', due)], TODAY)[0]?.key
    expect(keys('2026-11-29')).toBe('week')
    expect(keys('2026-12-06')).toBe('next')
    expect(keys('2026-12-07')).toBe('2026-12')
  })
})

describe('lateLabel', () => {
  it('counts the days past due, and is nothing on the day or before it', () => {
    expect(lateLabel('2026-11-20', TODAY)).toBe('6d late')
    expect(lateLabel('2026-11-25', TODAY)).toBe('1d late')
    expect(lateLabel(TODAY, TODAY)).toBeNull()
    expect(lateLabel('2026-11-30', TODAY)).toBeNull()
    expect(lateLabel(null, TODAY)).toBeNull()
  })
})

describe('the end lanes', () => {
  it('prints a due day with its weekday for the next two weeks, the day alone after', () => {
    expect(dueLane('2026-11-28', TODAY)).toBe('Sat 28 Nov')
    expect(dueLane('2026-12-01', TODAY)).toBe('Tue 1 Dec')
    expect(dueLane('2026-12-17', TODAY)).toBe('17 Dec')
    expect(dueLane(null, TODAY)).toBe('')
  })

  it('bands Done by its close, and prints the weekday only this week', () => {
    const done = (doneAt: string) => ({ doneAt })
    const bands = doneBands(
      [
        done('2026-11-24T10:00:00'),
        done('2026-11-18T10:00:00'),
        done('2026-10-28T10:00:00'),
        done('2026-09-02T10:00:00'),
      ],
      TODAY,
    )
    expect(bands.map((b) => b.label)).toEqual([
      'This week',
      'Last week',
      'October',
      'September',
    ])
    expect(closedLane('2026-11-24T10:00:00', TODAY)).toBe('Tue')
    expect(closedLane('2026-11-18T10:00:00', TODAY)).toBe('18 Nov')
  })
})
