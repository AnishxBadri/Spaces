import type { FxRate } from './fx'
import { rateFor, rateRowFor } from './fx'
import type { Reversible } from './reversal'
import { liveAt } from './reversal'
import type { CashFlow } from './xirr'
import { xirr } from './xirr'

/**
 * Derived metric kit: cost basis, realized, unrealized, MOIC/TVPI/RVPI/DPI,
 * gross XIRR — computed live from events, always as-of capable. Cash flows
 * convert at transaction-date rates, unrealized value at the as-of-date rate,
 * so FX gain/loss lands inside base-currency performance. With no as-of the
 * read is stated on the day of the latest fact it used: unrealized converts
 * at the latest rate on file, and XIRR's terminal flow sits on the later of
 * the latest event and that rate's day. A holding whose events share one
 * currency computes natively in it, needing no rates.
 *
 * Corrections are appends: the loader passes **originals only** —
 * never a compensating row — each stamped with `reversedAt`, the instant
 * its void was written. `liveAt` drops an event once the as-of day has
 * reached that instant, so an as-of date before the void still sees the
 * original. See `liveAt`.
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
  /**
   * latest mark ≤ asOf, a same-day tie going to the later in array order
   * (the loader hands marks in recording order); falls back to cost basis
   * when never marked
   */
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

/** Native amount when single-currency, else base at the given date's rate. */
function toReporting(
  amount: number,
  currency: string,
  date: string,
  ctx: Ctx,
): number {
  if (ctx.single !== null) return amount
  const rate = rateFor(ctx.fxRates, currency, date, ctx.baseCurrency)
  if (rate === null) {
    ctx.missing.push({ currency, date })
    return 0
  }
  return amount * rate
}

/**
 * A mark's value in the reporting currency, at the as-of rate or, with no
 * as-of, the latest rate on file — and the day of the rate row applied, so
 * the read can be stated on that day. `rateDay` is null when no row was
 * applied: native, base-currency, or missing. A missing rate is named on the
 * as-of day, else the mark's own day, never on a day nobody could enter.
 */
function markToReporting(
  mark: MetricMark,
  ctx: Ctx,
  asOf: string | undefined,
): { value: number; rateDay: string | null } {
  if (ctx.single !== null || mark.currency === ctx.baseCurrency) {
    return { value: mark.fairValue, rateDay: null }
  }
  const row = rateRowFor(ctx.fxRates, mark.currency, ctx.asOf)
  if (row === null) {
    ctx.missing.push({ currency: mark.currency, date: asOf ?? mark.date })
    return { value: 0, rateDay: null }
  }
  return { value: mark.fairValue * row.rateToBase, rateDay: row.date }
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
  /**
   * `asOf` when given, else the latest fact the read used: the holding's
   * latest event date, or the day of the rate its mark converted at if later
   */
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
  // `liveAt` is whether its void had happened yet.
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
  // the mark date's; with no as-of, at the latest rate on file, so a newer
  // rate moves current value without a new mark.
  const held: { value: number; rateDay: string | null } = writtenOff
    ? { value: 0, rateDay: null }
    : lastMark !== null
      ? markToReporting(lastMark, ctx, opts.asOf)
      : { value: costBasis, rateDay: null }
  const unrealized = held.value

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
  // What is still held is stated on the day its value was true. With no
  // as-of that is the latest fact used — an event, or the rate the mark
  // converted at — so years of FX movement are never annualised over the
  // shorter span of the events.
  const terminalDate =
    opts.asOf !== undefined
      ? opts.asOf
      : [...investments, ...marks, ...distributions]
          .map((e) => e.date)
          .concat(held.rateDay ?? [])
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
