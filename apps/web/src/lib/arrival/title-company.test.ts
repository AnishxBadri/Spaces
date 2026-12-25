import { describe, expect, it } from 'vitest'
import { titleCompany, titlePhrases } from './title-company'

/**
 * The title rule with no database: the candidates stand in for what the
 * lookup returns, so a test may hand over names the title does not hold.
 */

const acme = { id: 'acme', name: 'Acme' }
const acmeLabs = { id: 'acme-labs', name: 'Acme Labs' }
const orbikraft = { id: 'orbikraft', name: 'Orbikraft' }
const tidewater = { id: 'tidewater', name: 'Tidewater Robotics' }

describe('titleCompany', () => {
  it.each([
    ['Investment committee: Orbikraft', [orbikraft], 'orbikraft'],
    ['investment committee: ORBIKRAFT', [orbikraft], 'orbikraft'],
    ['Tidewater Robotics — intro', [tidewater], 'tidewater'],
    ['Tidewater Robotics—intro', [tidewater], 'tidewater'],
    ['Tidewater intro', [tidewater], null],
    ['Orbikraftly sync', [orbikraft], null],
    ['Pre-Orbikraft sync', [orbikraft], 'orbikraft'],
    ['Weekly sync', [orbikraft], null],
  ])('%s', (title, candidates, named) => {
    expect(titleCompany(title, candidates)).toBe(named)
  })

  it('reads a name’s punctuation as a word break, as the title’s', () => {
    const inc = { id: 'inc', name: 'Satpuraforge, Inc.' }
    expect(
      titleCompany('Reference call: Satpuraforge Inc with Anjali', [inc]),
    ).toBe('inc')
  })

  it('never matches a name shorter than four characters', () => {
    const ola = { id: 'ola', name: 'Ola' }
    expect(titleCompany('Ola board call', [ola])).toBeNull()
    expect(titleCompany('Zeta board call', [{ id: 'z', name: 'Zeta' }])).toBe(
      'z',
    )
  })

  it('takes the longer of two names when one holds the other', () => {
    expect(titleCompany('Acme Labs intro', [acme, acmeLabs])).toBe('acme-labs')
    expect(titleCompany('Acme and Acme Labs', [acme, acmeLabs])).toBe(
      'acme-labs',
    )
    expect(titleCompany('Acme intro', [acme, acmeLabs])).toBe('acme')
  })

  it('names neither of two unrelated companies', () => {
    expect(
      titleCompany('Orbikraft and Tidewater Robotics', [orbikraft, tidewater]),
    ).toBeNull()
  })

  it('names neither of two companies of one name', () => {
    expect(
      titleCompany('Acme intro', [acme, { id: 'acme-2', name: 'ACME' }]),
    ).toBeNull()
  })

  it('names nothing without a title', () => {
    expect(titleCompany(null, [acme])).toBeNull()
  })
})

describe('titlePhrases', () => {
  it('is every run of the title’s words a name could be', () => {
    expect(titlePhrases('Investment committee: Orbikraft')).toEqual([
      'investment',
      'investment committee',
      'investment committee orbikraft',
      'committee',
      'committee orbikraft',
      'orbikraft',
    ])
  })

  it('leaves out runs too short to name a company or to find by trigram', () => {
    expect(titlePhrases('Q3 at ab cd')).toEqual([])
    expect(titlePhrases('Q3 at Zeta')).toEqual([
      'q3 at zeta',
      'at zeta',
      'zeta',
    ])
  })
})
