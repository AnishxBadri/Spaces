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
