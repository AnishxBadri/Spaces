import { describe, expect, it } from 'vitest'
import { fmtMoney } from './format'

// Intl joins a code and its figure with a no-break space; the fallback for a
// code Intl refuses does the same, so both read alike and never wrap apart.
const NBSP = '\u00a0'

describe('fmtMoney with an ISO code', () => {
  it('prints the full figure with the symbol and grouping', () => {
    expect(fmtMoney(1234, 'USD')).toBe('$1,234')
    expect(fmtMoney(-1234, 'USD')).toBe('-$1,234')
  })

  it('prints compact magnitudes with the symbol', () => {
    expect(fmtMoney(1_200_000, 'USD', { compact: true })).toBe('$1.2M')
    expect(fmtMoney(-2_500, 'USD', { compact: true })).toBe('-$2.5K')
    expect(fmtMoney(1_200_000, 'EUR', { compact: true })).toBe('€1.2M')
  })

  it('prints a well-formed unknown code with the symbol Intl gives it', () => {
    expect(fmtMoney(5, 'XYZ')).toBe(`XYZ${NBSP}5`)
    expect(fmtMoney(5, 'XYZ', { compact: true })).toBe('XYZ5')
  })
})

describe('fmtMoney with a code Intl refuses', () => {
  it.each(['U$D', '123', 'us '])(
    'prints %j as stored before the full figure',
    (code) => {
      expect(fmtMoney(1234, code)).toBe(`${code}${NBSP}1,234`)
      expect(fmtMoney(-1234, code)).toBe(`-${code}${NBSP}1,234`)
      expect(fmtMoney(1234.6, code)).toBe(`${code}${NBSP}1,235`)
    },
  )

  it.each(['U$D', '123', 'us '])(
    'prints %j as stored before the compact figure',
    (code) => {
      expect(fmtMoney(1_234, code, { compact: true })).toBe(
        `${code}${NBSP}1.2K`,
      )
      expect(fmtMoney(-1_200_000, code, { compact: true })).toBe(
        `-${code}${NBSP}1.2M`,
      )
      expect(fmtMoney(5, code, { compact: true })).toBe(`${code}${NBSP}5`)
    },
  )
})

describe('fmtMoney compact at a unit boundary', () => {
  it.each([
    [999_949, '$999.9K'],
    [999_950, '$1M'],
    [999_999, '$1M'],
    [999_999_999, '$1B'],
    [999.4, '$999'],
    [999.5, '$1K'],
    [999.6, '$1K'],
    [-999_950, '-$1M'],
    [1_000, '$1K'],
    [1_000_000, '$1M'],
  ])('prints %d as %s', (amount, expected) => {
    expect(fmtMoney(amount, 'USD', { compact: true })).toBe(expected)
  })

  const unitSize: Record<string, number> = { '': 1, K: 1e3, M: 1e6, B: 1e9 }
  const near = [0.999, 0.9994, 0.9995, 0.9999, 1, 1.0001, 1.04, 1.05]
  const boundaries = [1e3, 1e6, 1e9].flatMap((u) => near.map((f) => u * f))
  const ordinary = [0, 0.4, 7, 42.5, 512, 1_234, 87_650, 3_210_000, 4.5e10]
  const amounts = [...boundaries, ...ordinary].flatMap((a) => [a, -a])

  it('never prints four digits in a unit that has one above it', () => {
    for (const amount of amounts) {
      const out = fmtMoney(amount, 'USD', { compact: true })
      const match = /^-?\$([\d.]+)([KMB]?)$/.exec(out)
      expect(match, `${amount} → ${out}`).not.toBeNull()
      const figure = Number(match?.[1])
      const unit = match?.[2] ?? ''
      if (unit !== 'B') expect(figure, `${amount} → ${out}`).toBeLessThan(1000)
    }
  })

  it('prints a rounding of the amount, not a different number', () => {
    for (const amount of amounts) {
      const out = fmtMoney(amount, 'USD', { compact: true })
      const match = /^-?\$([\d.]+)([KMB]?)$/.exec(out)
      const unit = match?.[2] ?? ''
      const size = unitSize[unit] ?? Number.NaN
      const printed = Number(match?.[1]) * size
      // A plain figure rounds to the whole unit; a lettered one to a tenth.
      const tolerance = unit === '' ? 0.5 : 0.06 * size
      expect(
        Math.abs(printed - Math.abs(amount)),
        `${amount} → ${out}`,
      ).toBeLessThanOrEqual(tolerance)
    }
  })
})

describe('fmtMoney never throws', () => {
  const codes = [
    'USD',
    'EUR',
    'INR',
    'JPY',
    'XYZ',
    'QQQ',
    'U$D',
    '123',
    '€€€',
    'us ',
    'AB1',
    '',
    'USDX',
  ]
  const amounts = [0, -0, 1, -1, 0.4, -999.5, 1234.56, -5_000_000, 3e12]

  it('returns a non-empty string with a digit for every code and amount', () => {
    for (const code of codes) {
      for (const amount of amounts) {
        for (const compact of [false, true]) {
          const out = fmtMoney(amount, code, { compact })
          expect(out, `${code} ${amount} ${compact}`).toMatch(/\d/)
        }
      }
    }
  })
})
