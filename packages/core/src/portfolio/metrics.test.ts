import { describe, expect, it } from 'vitest'
import { holdingMetrics } from './metrics'
import { ownership } from './ownership'
import { rateFor } from './fx'
import { xirr } from './xirr'

const BASE = { baseCurrency: 'INR' }

describe('holdingMetrics', () => {
  it('computes the full kit for a single-currency holding, no rates needed', () => {
    const result = holdingMetrics(
      {
        investments: [
          { date: '2022-01-01', amount: 100, currency: 'USD' },
          { date: '2023-01-01', amount: 50, currency: 'USD' },
        ],
        marks: [{ date: '2024-01-01', fairValue: 450, currency: 'USD' }],
        distributions: [
          { date: '2023-06-01', amount: 30, currency: 'USD', kind: 'dividend' },
        ],
      },
      BASE,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const m = result.metrics
    expect(m.currency).toBe('USD')
    expect(m.costBasis).toBe(150)
    expect(m.realized).toBe(30)
    expect(m.unrealized).toBe(450)
    expect(m.moic).toBeCloseTo(480 / 150, 10)
    expect(m.dpi).toBeCloseTo(30 / 150, 10)
    expect(m.rvpi).toBeCloseTo(450 / 150, 10)
    expect(m.lastMarkDate).toBe('2024-01-01')
    expect(m.grossXirr).toBeGreaterThan(0)
  })

  it('falls back to cost basis when never marked, with staleness visible', () => {
    const result = holdingMetrics(
      {
        investments: [{ date: '2023-01-01', amount: 100, currency: 'INR' }],
        marks: [],
        distributions: [],
      },
      BASE,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.metrics.unrealized).toBe(100)
    expect(result.metrics.lastMarkDate).toBeNull()
    expect(result.metrics.moic).toBeCloseTo(1, 10)
  })

  it('write-off zeroes unrealized even without a final zero mark', () => {
    const result = holdingMetrics(
      {
        investments: [{ date: '2022-01-01', amount: 100, currency: 'INR' }],
        marks: [{ date: '2022-06-01', fairValue: 300, currency: 'INR' }],
        distributions: [
          { date: '2024-01-01', amount: 0, currency: 'INR', kind: 'writeoff' },
        ],
      },
      BASE,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.metrics.writtenOff).toBe(true)
    expect(result.metrics.unrealized).toBe(0)
    expect(result.metrics.moic).toBeCloseTo(0, 10)
    expect(result.metrics.grossXirr).toBe(-1)
  })

  it('a mark dated after the write-off revives the position', () => {
    const result = holdingMetrics(
      {
        investments: [{ date: '2022-01-01', amount: 100, currency: 'INR' }],
        marks: [{ date: '2025-01-01', fairValue: 500, currency: 'INR' }],
        distributions: [
          { date: '2024-01-01', amount: 0, currency: 'INR', kind: 'writeoff' },
        ],
      },
      BASE,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.metrics.writtenOff).toBe(false)
    expect(result.metrics.unrealized).toBe(500)
  })

  it('as-of filters events: the past has no knowledge of later marks', () => {
    const events = {
      investments: [{ date: '2022-01-01', amount: 100, currency: 'INR' }],
      marks: [
        { date: '2022-12-01', fairValue: 200, currency: 'INR' },
        { date: '2024-01-01', fairValue: 800, currency: 'INR' },
      ],
      distributions: [],
    }
    const at2023 = holdingMetrics(events, { ...BASE, asOf: '2023-06-30' })
    expect(at2023.ok).toBe(true)
    if (!at2023.ok) return
    expect(at2023.metrics.unrealized).toBe(200)
    expect(at2023.metrics.lastMarkDate).toBe('2022-12-01')
  })

  it('mixed currencies convert flows at transaction-date rates, marks at as-of', () => {
    const result = holdingMetrics(
      {
        investments: [{ date: '2022-01-01', amount: 100, currency: 'USD' }],
        marks: [{ date: '2023-01-01', fairValue: 200, currency: 'USD' }],
        distributions: [
          { date: '2023-01-01', amount: 10, currency: 'INR', kind: 'dividend' },
        ],
      },
      {
        baseCurrency: 'INR',
        asOf: '2023-06-01',
        fxRates: [
          { currency: 'USD', date: '2022-01-01', rateToBase: 75 },
          { currency: 'USD', date: '2023-05-01', rateToBase: 82 },
        ],
      },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // check at historical 75, mark at as-of-date rate 82
    expect(result.metrics.currency).toBe('INR')
    expect(result.metrics.costBasis).toBe(7500)
    expect(result.metrics.realized).toBe(10)
    expect(result.metrics.unrealized).toBe(16400)
  })

  it('surfaces missing rates instead of faking 1.0', () => {
    const result = holdingMetrics(
      {
        investments: [{ date: '2022-01-01', amount: 100, currency: 'USD' }],
        marks: [],
        distributions: [
          { date: '2023-01-01', amount: 5, currency: 'INR', kind: 'dividend' },
        ],
      },
      { baseCurrency: 'INR', fxRates: [] },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.missingRates).toEqual([
      { currency: 'USD', date: '2022-01-01' },
    ])
  })

  describe('a foreign mark with no as-of converts at the latest rate on file', () => {
    // An INR dividend makes the holding mixed-currency, so the USD mark
    // must convert to base.
    const holding = (markDate: string) => ({
      investments: [{ date: '2022-01-01', amount: 100, currency: 'USD' }],
      marks: [{ date: markDate, fairValue: 200, currency: 'USD' }],
      distributions: [
        {
          date: '2022-06-01',
          amount: 10,
          currency: 'INR',
          kind: 'dividend' as const,
        },
      ],
    })

    it('a rate newer than the mark moves current value, as a read of today does', () => {
      const fxRates = [
        { currency: 'USD', date: '2022-01-01', rateToBase: 75 },
        { currency: 'USD', date: '2023-05-01', rateToBase: 82 },
      ]
      const now = holdingMetrics(holding('2023-01-01'), {
        baseCurrency: 'INR',
        fxRates,
      })
      const today = holdingMetrics(holding('2023-01-01'), {
        baseCurrency: 'INR',
        fxRates,
        asOf: '2026-12-27',
      })
      expect(now.ok && now.metrics.unrealized).toBe(16400)
      expect(today.ok && today.metrics.unrealized).toBe(16400)
    })

    it('a rate dated only after the mark still converts it', () => {
      const events = {
        investments: [],
        marks: [{ date: '2023-01-01', fairValue: 200, currency: 'USD' }],
        distributions: [
          {
            date: '2022-06-01',
            amount: 10,
            currency: 'INR',
            kind: 'dividend' as const,
          },
        ],
      }
      const fxRates = [{ currency: 'USD', date: '2024-02-01', rateToBase: 83 }]
      const now = holdingMetrics(events, { baseCurrency: 'INR', fxRates })
      expect(now.ok && now.metrics.unrealized).toBe(200 * 83)

      // An as-of before that rate's day has no USD rate to use.
      const before = holdingMetrics(events, {
        baseCurrency: 'INR',
        fxRates,
        asOf: '2023-06-01',
      })
      expect(before.ok).toBe(false)
      if (before.ok) return
      expect(before.missingRates).toEqual([
        { currency: 'USD', date: '2023-06-01' },
      ])
    })

    it('with no rate at all, the missing rate is named on the mark day, never the sentinel', () => {
      const result = holdingMetrics(
        {
          investments: [],
          marks: [{ date: '2023-01-01', fairValue: 200, currency: 'USD' }],
          distributions: [
            {
              date: '2022-06-01',
              amount: 10,
              currency: 'INR',
              kind: 'dividend',
            },
          ],
        },
        { baseCurrency: 'INR', fxRates: [] },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.missingRates).toContainEqual({
        currency: 'USD',
        date: '2023-01-01',
      })
      expect(result.missingRates.map((m) => m.date)).not.toContain('9999-12-31')
    })

    it('no as-of agrees with an as-of on the latest fact used, for every rate set', () => {
      const rateDays = [
        { date: '2021-06-01', rateToBase: 70 },
        { date: '2023-03-01', rateToBase: 80 },
        { date: '2024-09-01', rateToBase: 90 },
      ]
      const markDays = ['2023-01-01', '2024-01-01']
      const latest = (days: Array<string>) =>
        days.reduce((a, b) => (b > a ? b : a))
      let compared = 0
      let okCompared = 0
      for (let subset = 0; subset < 1 << rateDays.length; subset++) {
        const fxRates = rateDays
          .filter((_, i) => (subset & (1 << i)) !== 0)
          .map((r) => ({ currency: 'USD', ...r }))
        for (const markDate of markDays) {
          const events = holding(markDate)
          // The day of the latest fact the read uses, from the fixture alone:
          // the latest event, or the newest USD rate, which the mark takes.
          const eventDays = [
            ...events.investments.map((e) => e.date),
            ...events.marks.map((e) => e.date),
            ...events.distributions.map((e) => e.date),
          ]
          const day = latest([...eventDays, ...fxRates.map((r) => r.date)])
          const now = holdingMetrics(events, { baseCurrency: 'INR', fxRates })
          const onDay = holdingMetrics(events, {
            baseCurrency: 'INR',
            fxRates,
            asOf: day,
          })
          const label = `rates ${subset}, mark ${markDate}, day ${day}`
          const comparable = (r: typeof now) =>
            r.ok
              ? {
                  ok: true,
                  costBasis: r.metrics.costBasis,
                  realized: r.metrics.realized,
                  unrealized: r.metrics.unrealized,
                  moic: r.metrics.moic,
                  lastMarkDate: r.metrics.lastMarkDate,
                  writtenOff: r.metrics.writtenOff,
                }
              : { ok: false }
          expect(comparable(now), label).toEqual(comparable(onDay))
          if (now.ok && onDay.ok) {
            expect(now.metrics.grossXirr, label).not.toBeNull()
            expect(now.metrics.grossXirr ?? NaN, label).toBeCloseTo(
              onDay.metrics.grossXirr ?? NaN,
              6,
            )
            okCompared++
          }
          compared++
        }
      }
      expect(compared).toBe(16)
      // Every rate set holding the 2021 rate prices the investment.
      expect(okCompared).toBe(8)
    })
  })

  describe('a foreign mark with no as-of is stated on the day of its rate', () => {
    // Base INR, forced to base: the USD mark converts at the newest rate,
    // years after the last event.
    const events = {
      investments: [{ date: '2022-01-01', amount: 100, currency: 'USD' }],
      marks: [{ date: '2022-01-31', fairValue: 100, currency: 'USD' }],
      distributions: [],
    }
    const fxRates = [
      { currency: 'USD', date: '2022-01-01', rateToBase: 75 },
      { currency: 'USD', date: '2026-01-01', rateToBase: 90 },
    ]
    const opts = {
      baseCurrency: 'INR',
      fxRates,
      reportIn: 'base' as const,
    }

    it('annualises the FX gain over the years it took, as the read on that day does', () => {
      const now = holdingMetrics(events, opts)
      const onRateDay = holdingMetrics(events, { ...opts, asOf: '2026-01-01' })
      expect(now.ok && onRateDay.ok).toBe(true)
      if (!now.ok || !onRateDay.ok) return
      expect(now.metrics.unrealized).toBe(9000)
      expect(onRateDay.metrics.unrealized).toBe(9000)
      expect(now.metrics.grossXirr ?? NaN).toBeCloseTo(
        onRateDay.metrics.grossXirr ?? NaN,
        6,
      )
      expect(now.metrics.grossXirr ?? NaN).toBeCloseTo(
        xirr([
          { date: '2022-01-01', amount: -7500 },
          { date: '2026-01-01', amount: 9000 },
        ]) ?? NaN,
        6,
      )
      expect(now.metrics.grossXirr ?? NaN).toBeLessThan(0.1)
    })

    it('a newest rate older than the latest event leaves the terminal day on that event', () => {
      const later = {
        ...events,
        distributions: [
          {
            date: '2027-03-01',
            amount: 10,
            currency: 'USD',
            kind: 'dividend' as const,
          },
        ],
      }
      const now = holdingMetrics(later, opts)
      const onEventDay = holdingMetrics(later, { ...opts, asOf: '2027-03-01' })
      expect(now.ok && onEventDay.ok).toBe(true)
      if (!now.ok || !onEventDay.ok) return
      expect(now.metrics.unrealized).toBe(9000)
      expect(now.metrics.grossXirr ?? NaN).toBeCloseTo(
        onEventDay.metrics.grossXirr ?? NaN,
        6,
      )
      expect(now.metrics.grossXirr ?? NaN).toBeCloseTo(
        xirr([
          { date: '2022-01-01', amount: -7500 },
          { date: '2027-03-01', amount: 900 },
          { date: '2027-03-01', amount: 9000 },
        ]) ?? NaN,
        6,
      )
    })

    it('a single-currency holding read natively applies no rate, so newer rates move nothing', () => {
      const result = holdingMetrics(events, { baseCurrency: 'INR', fxRates })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.metrics.currency).toBe('USD')
      expect(result.metrics.unrealized).toBe(100)
      expect(result.metrics.grossXirr ?? NaN).toBeCloseTo(
        xirr([
          { date: '2022-01-01', amount: -100 },
          { date: '2022-01-31', amount: 100 },
        ]) ?? NaN,
        6,
      )
    })
  })
})

describe('ownership', () => {
  it('builds a dilution history from priced shares and FD counts', () => {
    const o = ownership(
      [
        {
          date: '2022-01-01',
          amount: 100,
          instrument: 'priced',
          shares: 1000,
        },
      ],
      [
        { date: '2022-01-01', kind: 'Seed', sharesOutstanding: 10000 },
        { date: '2023-01-01', kind: 'Series A', sharesOutstanding: 20000 },
      ],
      [],
    )
    expect(o.kind).toBe('actual')
    if (o.kind !== 'actual') return
    expect(o.history).toHaveLength(2)
    expect(o.history[0].pct).toBeCloseTo(0.1, 10)
    expect(o.history[1].pct).toBeCloseTo(0.05, 10)
    expect(o.currentPct).toBeCloseTo(0.05, 10)
  })

  it('post-money SAFE shows implied % locked at signing', () => {
    const o = ownership(
      [
        {
          date: '2023-01-01',
          amount: 100_000,
          instrument: 'safe_post_money',
          cap: 5_000_000,
        },
      ],
      [],
      [],
    )
    expect(o).toEqual({ kind: 'implied', pct: 0.02 })
  })

  it('pre-money SAFEs and CCDs never fake a percentage', () => {
    for (const instrument of ['safe_pre_money', 'ccd'] as const) {
      const o = ownership(
        [{ date: '2023-01-01', amount: 100_000, instrument, cap: 5_000_000 }],
        [],
        [],
      )
      expect(o).toEqual({ kind: 'cost_basis_only', reason: 'unconverted' })
    }
  })

  it('mixed post-money SAFE + unconverted CCD degrades to cost basis', () => {
    const o = ownership(
      [
        {
          date: '2023-01-01',
          amount: 100_000,
          instrument: 'safe_post_money',
          cap: 5_000_000,
        },
        { date: '2023-06-01', amount: 50_000, instrument: 'ccd' },
      ],
      [],
      [],
    )
    expect(o).toEqual({ kind: 'cost_basis_only', reason: 'mixed' })
  })
})

describe('rateFor', () => {
  const rates = [
    { currency: 'USD', date: '2022-01-01', rateToBase: 75 },
    { currency: 'USD', date: '2023-01-01', rateToBase: 82 },
  ]
  it('picks the latest rate on or before the date', () => {
    expect(rateFor(rates, 'USD', '2022-06-01', 'INR')).toBe(75)
    expect(rateFor(rates, 'USD', '2023-01-01', 'INR')).toBe(82)
  })
  it('base currency is always 1; unknown is null, never 1', () => {
    expect(rateFor(rates, 'INR', '2022-06-01', 'INR')).toBe(1)
    expect(rateFor(rates, 'EUR', '2022-06-01', 'INR')).toBeNull()
    expect(rateFor(rates, 'USD', '2021-01-01', 'INR')).toBeNull()
  })
})
