import { describe, expect, it } from 'vitest'
import { decodeValue, valueValidator } from './registry'
import type { AttributeDef } from './registry'
import { resolveDefault, validateDefault } from './default-values'

/**
 * A date default accepted at attribute save must resolve, at birth, to a
 * value the write path takes: a bad default is refused when it is set.
 */

const date: Pick<AttributeDef, 'type' | 'options'> = {
  type: 'date',
  options: {},
}

describe('validateDefault, date durations', () => {
  it('refuses a duration that lands past year 9999', () => {
    expect(validateDefault(date, 'P10000Y')).toMatch(/./)
    expect(validateDefault(date, 'P8000Y')).toMatch(/./)
    expect(validateDefault(date, `P${'9'.repeat(20)}Y`)).toMatch(/./)
    expect(validateDefault(date, `P${'9'.repeat(20)}D`)).toMatch(/./)
  })

  it('keeps the everyday durations', () => {
    for (const d of ['P7D', 'P1Y', 'P2W', 'P1M', 'PT12H', 'P100Y'])
      expect(validateDefault(date, d), d).toBeNull()
  })

  it('refuses a fixed default that is not a real day', () => {
    expect(validateDefault(date, '2026-02-30')).toMatch(/Not a real date/)
    expect(validateDefault(date, '2026-03-01')).toBeNull()
  })

  it('every accepted duration births a value the validator takes', () => {
    const now = new Date('2026-12-27T23:30:00Z')
    const validator = valueValidator(date)
    for (const unit of ['Y', 'M', 'W', 'D'])
      for (const n of [0, 1, 7, 12, 100, 1000, 7000, 7900, 7972, 7974, 8000]) {
        const d = `P${n}${unit}`
        if (validateDefault(date, d) !== null) continue
        const born = resolveDefault(
          { ...date, options: { default: d } },
          {
            now,
            userId: null,
          },
        )
        expect(decodeValue(validator, born).success, d).toBe(true)
      }
  })
})
