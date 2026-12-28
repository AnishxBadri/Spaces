/**
 * The as-of gate on a voided ledger event.
 *
 * A correction is an append: the void writes a compensating event carrying
 * the *original's* date, so cost basis, MOIC and XIRR return to exactly
 * their pre-entry values — the pair cancels at every as-of date on or after
 * the original. What distinguishes the two rows is `created_at`: the
 * reversal's is the instant somebody decided the entry was wrong.
 *
 * That instant is what `reversedAt` carries. A reader asking "as on 2024-06-30"
 * about a mark voided in 2025 is asking what was believed then, and then the
 * mark was live — so a reversal is in effect only once the as-of day has
 * reached the void. Comparison is lexical on the date prefix, which is the
 * end-of-day reading the rest of the ledger uses for dates.
 *
 * The same question reads the original's own `created_at`, `recordedAt`. A
 * voided entry typed in after the as-of day was never on the books that day,
 * so it is not live there either: a voided event stands at `asOf` only while
 * `recordedAt <= asOf < reversedAt`. An entry that still stands is never
 * dropped for being recorded late — a back-dated cheque nobody voided is
 * truth about its date. A voided event without `recordedAt` is gated on the
 * void alone.
 *
 * **Nothing here depends on the negated amount.** The loader hands the pure
 * libs only originals — the compensating rows never arrive — because none of
 * the derived numbers net to zero under a negative row: `holdingMetrics`
 * picks the *latest* mark, `writtenOff` derives from the latest write-off
 * distribution, and `ownership()` filters `shares > 0`. The negation is
 * stored so a raw `SUM` over the table stays honest and the timeline can
 * show both rows; it is not how the metrics get their answer.
 */

/** An event that may have been voided by a compensating event citing it. */
export type Reversible = {
  /**
   * ISO timestamp of the reversal's `created_at` — the void instant — or
   * null/absent while the event stands. Never the reversal's `date`, which
   * is the original's.
   */
  reversedAt?: string | null | undefined
  /**
   * ISO timestamp of the event's own `created_at` — when it was entered,
   * not the date it carries. Read only once the event is voided.
   */
  recordedAt?: string | null | undefined
}

/**
 * Is the void in effect at `asOf`? An absent `asOf` means "everything",
 * which includes every void that has happened.
 */
export function reversalInEffect(
  reversedAt: string | null | undefined,
  asOf?: string | undefined,
): boolean {
  if (reversedAt === null || reversedAt === undefined) return false
  return asOf === undefined || reversedAt.slice(0, 10) <= asOf
}

/**
 * Did this event stand at `asOf`? A voided one stands only between the day
 * it was recorded and the day it was voided; an unvoided one always does.
 */
function standsAt(e: Reversible, asOf?: string | undefined): boolean {
  if (e.reversedAt === null || e.reversedAt === undefined) return true
  if (reversalInEffect(e.reversedAt, asOf)) return false
  const recorded = e.recordedAt
  return (
    asOf === undefined ||
    recorded === null ||
    recorded === undefined ||
    recorded.slice(0, 10) <= asOf
  )
}

/**
 * The events that still stand at `asOf` — a reversed one drops out once its
 * void is in effect, and at any as-of day before it was recorded.
 */
export function liveAt<T extends Reversible>(
  events: Array<T>,
  asOf?: string | undefined,
): Array<T> {
  return events.filter((e) => standsAt(e, asOf))
}
