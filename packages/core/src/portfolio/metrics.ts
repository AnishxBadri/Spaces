import type { FxRate } from './fx'
import { rateFor } from './fx'
import type { Reversible } from './reversal'
import { liveAt } from './reversal'
import type { CashFlow } from './xirr'
import { xirr } from './xirr'

/**
 * Derived metric kit: cost basis, realized, unrealized, MOIC/TVPI/RVPI/DPI,
 * gross XIRR — computed live from events, always as-of capable. Cash flows
 * convert at transaction-date rates, unrealized value at the as-of-date rate
 * (the latest rate on file when no as-of is given), so FX gain/loss lands
 * inside base-currency performance. A holding whose
 * events share one currency computes natively in it, needing no rates.
 *
 * Corrections are appends: the loader passes **originals only** —
 * never a compensating row — each stamped with `reversedAt`, the instant
 * its void was written, and `recordedAt`, when it was entered. `liveAt` keeps
 * a voided event only on as-of days from its entry until its void, so an
 * as-of date sees what stood on the books then. See `liveAt`.
 */

export type MetricInvestment = Reversible & {
  date: string
  amount: number
  currency: string
}
export type MetricMark = Reversible & {
  date: string
  fairValue: number
  currency: string
}
export type MetricDistribution = Reversible & {
  date: string
  amount: number
  currency: string
  kind: 'exit' | 'secondary' | 'dividend' | 'writeoff'
}

export type HoldingEvents = {
  investments: Array<MetricInvestment>
  marks: Array<MetricMark>
  distributions: Array<MetricDistribution>
}

export type HoldingMetrics = {
  /** currency the numbers are denominated in (base, or the single native one) */
  currency: string
  costBasis: number
  realized: number
  /** latest mark ≤ asOf; falls back to cost basis when never marked */
  unrealized: number
  lastMarkDate: string | null
  writtenOff: boolean
  moic: number | null
  tvpi: number | null
  rvpi: number | null
  dpi: number | null
  /** annualized, e.g. 0.15 = 15% */
  grossXirr: number | null
}

export type MetricsResult =
  | { ok: true; metrics: HoldingMetrics }
  | { ok: false; missingRates: Array<{ currency: string; date: string }> }

type Ctx = {
  baseCurrency: string
  fxRates: Array<FxRate>
  asOf: string
  single: string | null
  missing: Array<{ currency: string; date: string }>
}

/**
 * Native amount when single-currency, else base at the given date's rate.
 * A missing rate is reported at `missingDate`, which must be a real day.
 */
function toReporting(
  amount: number,
  currency: string,
  date: string,
  ctx: Ctx,
  missingDate: string = date,
): number {
  if (ctx.single !== null) return amount
  const rate = rateFor(ctx.fxRates, currency, date, ctx.baseCurrency)
  if (rate === null) {
    ctx.missing.push({ currency, date: missingDate })
    return 0
  }
  return amount * rate
}

export type MetricsOptions = {
  baseCurrency: string
  fxRates?: Array<FxRate> | undefined
  /** ISO date; defaults to including everything */
  asOf?: string | undefined
  /**
   * 'base' disables the single-currency native shortcut so results are
   * always in base currency — required when rolling holdings up.
   */
  reportIn?: 'native' | 'base'
}

/**
 * A holding's dated cash in the reporting currency — investments negative,
 * distributions positive — and what is still held. `portfolioRollup` pools
 * these for the book's XIRR.
 */
export type HoldingCashFlows = {
  cash: Array<CashFlow>
  unrealized: number
  /** `asOf` when given, else the holding's latest event date */
  terminalDate: string
}

export type CashFlowsResult =
  | ({ ok: true } & HoldingCashFlows)
  | { ok: false; missingRates: Array<{ currency: string; date: string }> }

export function holdingMetrics(
  events: HoldingEvents,
  opts: MetricsOptions,
): MetricsResult {
  const r = evaluate(events, opts)
  return r.ok ? { ok: true, metrics: r.metrics } : r
}

/** The cash flows `holdingMetrics` solves its XIRR over, on the same rules. */
export function holdingCashFlows(
  events: HoldingEvents,
  opts: MetricsOptions,
): CashFlowsResult {
  const r = evaluate(events, opts)
  return r.ok ? { ok: true, ...r.flows } : r
}

function evaluate(
  events: HoldingEvents,
  opts: MetricsOptions,
):
  | { ok: true; metrics: HoldingMetrics; flows: HoldingCashFlows }
  | { ok: false; missingRates: Array<{ currency: string; date: string }> } {
  const asOf = opts.asOf ?? '9999-12-31'
  // Two windows, one date: `date <= asOf` is when the event happened,
  // `liveAt` is whether it stood on the books that day.
  const window = opts.asOf
  const investments = liveAt(
    events.investments.filter((e) => e.date <= asOf),
    window,
  )
  const marks = liveAt(
    events.marks.filter((e) => e.date <= asOf),
    window,
  )
  const distributions = liveAt(
    events.distributions.filter((e) => e.date <= asOf),
    window,
  )

  const currencies = new Set([
    ...investments.map((e) => e.currency),
    ...marks.map((e) => e.currency),
    ...distributions.map((e) => e.currency),
  ])
  const single =
    opts.reportIn === 'base' || currencies.size !== 1
      ? null
      : [...currencies][0]

  const ctx: Ctx = {
    baseCurrency: opts.baseCurrency,
    fxRates: opts.fxRates ?? [],
    asOf,
    single,
    missing: [],
  }

  const costBasis = investments.reduce(
    (sum, e) => sum + toReporting(e.amount, e.currency, e.date, ctx),
    0,
  )
  const realized = distributions.reduce(
    (sum, e) => sum + toReporting(e.amount, e.currency, e.date, ctx),
    0,
  )

  const lastMark =
    marks.length > 0 ? marks.reduce((a, b) => (b.date >= a.date ? b : a)) : null
  // A write-off zeroes residual value even if nobody entered a final 0
  // mark — but a mark dated *after* the latest write-off wins (revivals
  // happen; the newest dated statement about value is the truth).
  const lastWriteoff = distributions
    .filter((d) => d.kind === 'writeoff')
    .reduce<string | null>(
      (a, d) => (a === null || d.date > a ? d.date : a),
      null,
    )
  const writtenOff =
    lastWriteoff !== null &&
    (lastMark === null || lastMark.date <= lastWriteoff)
  // Marks convert at the as-of rate (current value in today's money), not
  // the mark date's; with no as-of, the sentinel picks the latest rate on
  // file, so a newer rate moves current value without a new mark. The
  // sentinel is no day anyone can enter a rate for, so a missing rate is
  // reported against the mark's own date instead.
  const unrealized = writtenOff
    ? 0
    : lastMark !== null
      ? toReporting(
          lastMark.fairValue,
          lastMark.currency,
          asOf,
          ctx,
          opts.asOf ?? lastMark.date,
        )
      : costBasis

  if (ctx.missing.length > 0) {
    return { ok: false, missingRates: ctx.missing }
  }

  const cash: Array<CashFlow> = [
    ...investments.map((e) => ({
      date: e.date,
      amount: -toReporting(e.amount, e.currency, e.date, ctx),
    })),
    ...distributions.map((e) => ({
      date: e.date,
      amount: toReporting(e.amount, e.currency, e.date, ctx),
    })),
  ]
  const terminalDate =
    asOf !== '9999-12-31'
      ? asOf
      : [...investments, ...marks, ...distributions]
          .map((e) => e.date)
          .reduce((a, b) => (b > a ? b : a), '0000-01-01')
  const flows: Array<CashFlow> =
    unrealized > 0
      ? [...cash, { date: terminalDate, amount: unrealized }]
      : cash

  const ratio = (n: number) => (costBasis > 0 ? n / costBasis : null)
  // Total loss has no root for the NPV solver — the rate is -100% by
  // definition, not undefined.
  const totalLoss = costBasis > 0 && realized + unrealized === 0
  return {
    ok: true,
    metrics: {
      currency: single ?? opts.baseCurrency,
      costBasis,
      realized,
      unrealized,
      lastMarkDate: lastMark?.date ?? null,
      writtenOff,
      moic: ratio(realized + unrealized),
      tvpi: ratio(realized + unrealized),
      rvpi: ratio(unrealized),
      dpi: ratio(realized),
      grossXirr: totalLoss ? -1 : xirr(flows),
    },
    flows: { cash, unrealized, terminalDate },
  }
}
