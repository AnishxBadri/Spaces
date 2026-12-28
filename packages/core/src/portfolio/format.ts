/**
 * Display formatting for the Portfolio surfaces. Client-safe (no server
 * imports). Money is compact by default — a portfolio table is about
 * magnitudes, the detail view shows exact figures.
 */

// The grouped integer the full branch prints after a code Intl refuses.
const grouped = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

export function fmtMoney(
  amount: number,
  currency: string,
  opts?: { compact?: boolean },
): string {
  const format = currencyFormat(currency)
  const sign = amount < 0 ? '-' : ''
  // Compact is hand-rolled: Intl's compact notation differs across ICU
  // builds (Node vs browser), which breaks SSR hydration.
  if (opts?.compact) {
    const symbol = currencySymbol(format, currency)
    return `${sign}${symbol}${compactFigure(Math.abs(amount))}`
  }
  if (format) return format.format(amount)
  return `${sign}${unknownSymbol(currency)}${grouped.format(Math.abs(amount))}`
}

/**
 * Null when Intl refuses the code (anything but three ASCII letters). Stored
 * history is never rewritten, so a malformed code must still print.
 */
function currencyFormat(currency: string): Intl.NumberFormat | null {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    })
  } catch {
    return null
  }
}

// The unit is chosen after rounding: a figure that rounds to 1000 in one unit
// prints as 1 in the next (999,950 is $1M, not $1000K). B has no unit above.
function compactFigure(abs: number): string {
  const whole = Math.round(abs)
  // NaN prints as itself, unitless.
  if (whole < 1e3 || Number.isNaN(whole)) return `${whole}`
  const thousands = (abs / 1e3).toFixed(1)
  if (Number(thousands) < 1e3) return `${trim1(thousands)}K`
  const millions = (abs / 1e6).toFixed(1)
  if (Number(millions) < 1e3) return `${trim1(millions)}M`
  return `${trim1((abs / 1e9).toFixed(1))}B`
}

function trim1(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s
}

// The code as stored and a no-break space, the form Intl itself gives a
// well-formed code it has no symbol for.
function unknownSymbol(currency: string): string {
  return `${currency}\u00a0`
}

function currencySymbol(
  format: Intl.NumberFormat | null,
  currency: string,
): string {
  const part = format?.formatToParts(0).find((p) => p.type === 'currency')
  return part?.value ?? unknownSymbol(currency)
}

export function fmtMultiple(x: number | null): string {
  return x === null ? '—' : `${x.toFixed(2)}×`
}

export function fmtPct(x: number | null): string {
  return x === null ? '—' : `${(x * 100).toFixed(1)}%`
}

export function fmtXirr(x: number | null): string {
  return x === null ? '—' : `${(x * 100).toFixed(1)}%`
}
