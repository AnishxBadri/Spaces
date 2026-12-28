import { describe, expect, it } from 'vitest'
import { decodeValue, valueValidator } from './registry'

/**
 * The `date` validator takes a real calendar day only: the YYYY-MM-DD shape
 * alone lets through days that no reader can render or compute on.
 */

const date = valueValidator({ type: 'date', options: {} })
const accepts = (value: string) => decodeValue(date, value).success
const messageOf = (value: string) => {
  const parsed = decodeValue(date, value)
  return parsed.success ? null : parsed.message
}

const pad = (n: number, width: number) => String(n).padStart(width, '0')

describe('date validator, examples', () => {
  it('refuses a day that is not on the calendar', () => {
    for (const v of ['2026-13-45', '2026-02-30', '0000-00-00', '9999-99-99'])
      expect(messageOf(v), v).toBe('Not a real date')
  })

  it('keeps the shape message for a wrong shape', () => {
    expect(messageOf('2026-7-30')).toBe('Expected YYYY-MM-DD')
    expect(messageOf('30/07/2026')).toBe('Expected YYYY-MM-DD')
  })

  it('knows the leap years', () => {
    expect(accepts('2024-02-29')).toBe(true)
    expect(accepts('2000-02-29')).toBe(true)
    expect(accepts('2023-02-29')).toBe(false)
    expect(accepts('2100-02-29')).toBe(false)
  })

  it('takes the first and last representable days', () => {
    expect(accepts('0001-01-01')).toBe(true)
    expect(accepts('9999-12-31')).toBe(true)
  })
})

describe('date validator, properties', () => {
  const years = [1999, 2000, 2001, 2024, 2100]
  const all = years.flatMap((y) =>
    Array.from({ length: 14 }, (_m, m) =>
      Array.from({ length: 33 }, (_d, d) => ({ y, m, d })),
    ).flat(),
  )

  it('accepts exactly the days UTC calendar arithmetic round-trips', () => {
    for (const { y, m, d } of all) {
      const value = `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`
      const t = new Date(Date.UTC(y, m - 1, d))
      const real =
        t.getUTCFullYear() === y &&
        t.getUTCMonth() === m - 1 &&
        t.getUTCDate() === d
      expect(accepts(value), value).toBe(real)
    }
  })

  it('every accepted value reads back as itself through Date', () => {
    const accepted = all
      .map(({ y, m, d }) => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`)
      .filter(accepts)
    // 5 years × 365, plus the leap days of 2000 and 2024.
    expect(accepted).toHaveLength(5 * 365 + 2)
    for (const value of accepted)
      expect(new Date(value).toISOString().slice(0, 10)).toBe(value)
  })
})
