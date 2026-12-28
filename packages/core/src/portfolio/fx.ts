/**
 * Currency conversion against the workspace base.
 * Original currency is truth; conversion happens at read. Lookup is the
 * latest rate ≤ the requested date. A missing rate returns null — callers
 * surface it ("N events need a rate"), never assume 1.0.
 */

export type FxRate = {
  currency: string
  date: string
  rateToBase: number
}

/**
 * The rate row in force on a date: the latest one ≤ date for the currency.
 * Callers that state a value on the day of its rate need the row, not only
 * the number. Knows nothing of the base currency, which needs no row.
 */
export function rateRowFor(
  rates: Array<FxRate>,
  currency: string,
  date: string,
): FxRate | null {
  let best: FxRate | null = null
  for (const r of rates) {
    if (r.currency !== currency || r.date > date) continue
    if (best === null || r.date > best.date) best = r
  }
  return best
}

/** Latest rate ≤ date for a currency; 1 for the base itself. */
export function rateFor(
  rates: Array<FxRate>,
  currency: string,
  date: string,
  baseCurrency: string,
): number | null {
  if (currency === baseCurrency) return 1
  return rateRowFor(rates, currency, date)?.rateToBase ?? null
}
