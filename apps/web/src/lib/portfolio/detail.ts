import { Effect, Schema } from 'effect'
import { asc, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, workspace } from '@spaces/db/schema'
import {
  distribution,
  fxRate,
  holding,
  investment,
  mark,
  round,
} from '@spaces/db/schema/portfolio'
import { user } from '@spaces/db/schema/auth'
import { holdingMetrics } from '@spaces/core/portfolio/metrics'
import type { HoldingEvents } from '@spaces/core/portfolio/metrics'
import { ownership } from '@spaces/core/portfolio/ownership'
import type { OwnershipSale } from '@spaces/core/portfolio/ownership'
import { portfolioRollup } from '@spaces/core/portfolio/rollup'
import type { FxRate } from '@spaces/core/portfolio/fx'
import { portfolioQuery } from './query'

/**
 * The portfolio read layer — the loader the server fns call once they have a
 * user. Not in the server fns' module, which the client-imported barrel
 * re-exports wholesale: that barrel carries server fns and types only.
 *
 * **Reader contract for reversals.** A void appends a
 * compensating row citing the original; the pure libs never see that row.
 * `partitionReversals` keeps the originals and stamps each with
 * `reversedAt` — the reversal's `created_at`, which is the void instant —
 * and `recordedAt`, its own `created_at`. `holdingMetrics`/`ownership` drop a
 * voided event once the as-of day has reached the void, and at any as-of day
 * before it was recorded, so an as-of date sees what stood on the books then.
 *
 * Nothing derived leans on the negation cancelling, because nothing derived
 * is a plain sum: `holdingMetrics` picks the *latest* mark, `writtenOff`
 * reads the latest write-off distribution, and `ownership()` filters
 * `shares > 0` and `sharesSold > 0`. The negation is stored so a raw SQL `SUM` over the table
 * stays honest and the timeline can show the correction.
 */

export const num = (s: string | null): number | null =>
  s === null ? null : Number(s)

/** The tear sheet names a holding that is not there. */
export class HoldingDetailNotFound extends Schema.TaggedError<HoldingDetailNotFound>()(
  'HoldingDetailNotFound',
  { message: Schema.String },
) {}

export const baseCurrencyProgram = Effect.fn('baseCurrency')(function* () {
  const ws = (yield* portfolioQuery(() =>
    db.select({ settings: workspace.settings }).from(workspace),
  )).at(0)
  const base = ws?.settings.base_currency
  return base !== undefined && base.length === 3 ? base : 'USD'
})

/** {@link baseCurrencyProgram}, for a caller that is not a program. */
export const baseCurrency = (): Promise<string> =>
  Effect.runPromise(baseCurrencyProgram())

export const loadFxRatesProgram = Effect.fn('loadFxRates')(function* () {
  const rows = yield* portfolioQuery(() =>
    db
      .select({
        currency: fxRate.currency,
        date: fxRate.date,
        rateToBase: fxRate.rateToBase,
      })
      .from(fxRate),
  )
  return rows.map((r): FxRate => ({
    currency: r.currency,
    date: r.date,
    rateToBase: Number(r.rateToBase),
  }))
})

/** {@link loadFxRatesProgram}, for a caller that is not a program. */
export const loadFxRates = (): Promise<Array<FxRate>> =>
  Effect.runPromise(loadFxRatesProgram())

/**
 * One table's rows split into what the pure libs read and what the timeline
 * shows beneath it. A compensating row is recognized by `reverses_id`.
 */
export function partitionReversals<
  T extends { id: string; reversesId: string | null; createdAt: Date },
>(rows: Array<T>): { originals: Array<T>; reversalOf: Map<string, T> } {
  const reversalOf = new Map<string, T>()
  const originals: Array<T> = []
  for (const r of rows) {
    if (r.reversesId === null) originals.push(r)
    else reversalOf.set(r.reversesId, r)
  }
  return { originals, reversalOf }
}

/**
 * The holding's distributions as `ownership()` reads them: originals only,
 * each with its shares sold (null on a dividend or a write-off).
 */
export function ownershipSales<
  T extends {
    id: string
    date: string
    sharesSold: string | null
    reversesId: string | null
    createdAt: Date
  },
>(part: {
  originals: Array<T>
  reversalOf: Map<string, T>
}): Array<OwnershipSale> {
  return part.originals.map((r) => ({
    date: r.date,
    sharesSold: num(r.sharesSold),
    reversedAt: reversedAtOf(part.reversalOf, r.id),
    recordedAt: r.createdAt.toISOString(),
  }))
}

/** The void instant the pure libs gate on, or null while the event stands. */
export function reversedAtOf(
  reversalOf: Map<string, { createdAt: Date }>,
  id: string,
): string | null {
  return reversalOf.get(id)?.createdAt.toISOString() ?? null
}

/**
 * The ledger the detail view renders: every original in date order with its
 * compensating row immediately beneath it, so "struck, and here is why"
 * needs no client-side pairing. `reversedAt` marks an original as struck;
 * `reversesId` marks the row that struck it, and it carries the voider's
 * name and the day the void was written.
 */
export type ReversalMarks = {
  /** Non-null on the compensating row: the id of the entry it voids. */
  reversesId: string | null
  /** Non-null on a struck original: the instant it was voided. */
  reversedAt: string | null
  voidedBy: string | null
  voidedOn: string | null
}

export function withReversalsBeneath<
  T extends {
    id: string
    reversesId: string | null
    createdAt: Date
    createdBy: string | null
  },
  TShape,
>(
  part: { originals: Array<T>; reversalOf: Map<string, T> },
  voidedBy: (createdBy: string | null) => string | null,
  shape: (row: T) => TShape,
): Array<TShape & ReversalMarks> {
  return part.originals.flatMap((r) => {
    const reversal = part.reversalOf.get(r.id)
    const original = {
      ...shape(r),
      reversesId: null,
      reversedAt: reversal?.createdAt.toISOString() ?? null,
      voidedBy: null,
      voidedOn: null,
    }
    if (reversal === undefined) return [original]
    return [
      original,
      {
        ...shape(reversal),
        reversesId: r.id,
        reversedAt: null,
        voidedBy: voidedBy(reversal.createdBy),
        voidedOn: reversal.createdAt.toISOString().slice(0, 10),
      },
    ]
  })
}

export type LoadedHolding = {
  events: HoldingEvents
  ownershipInputs: Array<{
    date: string
    amount: number
    instrument: 'priced' | 'safe_post_money' | 'safe_pre_money' | 'ccd'
    shares: number | null
    cap: number | null
    reversedAt: string | null
    recordedAt: string
  }>
  ownershipSales: Array<OwnershipSale>
}

export const loadHoldingEventsProgram = Effect.fn('loadHoldingEvents')(
  function* (holdingIds: Array<string>) {
    const byHolding = new Map<string, LoadedHolding>()
    for (const id of holdingIds) {
      byHolding.set(id, {
        events: { investments: [], marks: [], distributions: [] },
        ownershipInputs: [],
        ownershipSales: [],
      })
    }
    if (holdingIds.length === 0) return byHolding
    const [investments, marks, distributions] = yield* Effect.all(
      [
        portfolioQuery(() =>
          db
            .select()
            .from(investment)
            .where(inArray(investment.holdingId, holdingIds))
            .orderBy(asc(investment.date)),
        ),
        portfolioQuery(() =>
          db
            .select()
            .from(mark)
            .where(inArray(mark.holdingId, holdingIds))
            .orderBy(asc(mark.date)),
        ),
        portfolioQuery(() =>
          db
            .select()
            .from(distribution)
            .where(inArray(distribution.holdingId, holdingIds))
            .orderBy(asc(distribution.date)),
        ),
      ],
      { concurrency: 'unbounded' },
    )
    const inv = partitionReversals(investments)
    const mk = partitionReversals(marks)
    const dist = partitionReversals(distributions)
    for (const r of inv.originals) {
      const h = byHolding.get(r.holdingId)
      const reversedAt = reversedAtOf(inv.reversalOf, r.id)
      const recordedAt = r.createdAt.toISOString()
      h?.events.investments.push({
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        reversedAt,
        recordedAt,
      })
      h?.ownershipInputs.push({
        date: r.date,
        amount: Number(r.amount),
        instrument: r.instrument,
        shares: num(r.shares),
        cap: num(r.cap),
        reversedAt,
        recordedAt,
      })
    }
    for (const r of mk.originals) {
      byHolding.get(r.holdingId)?.events.marks.push({
        date: r.date,
        fairValue: Number(r.fairValue),
        currency: r.currency,
        reversedAt: reversedAtOf(mk.reversalOf, r.id),
        recordedAt: r.createdAt.toISOString(),
      })
    }
    for (const r of dist.originals) {
      const h = byHolding.get(r.holdingId)
      const reversedAt = reversedAtOf(dist.reversalOf, r.id)
      const recordedAt = r.createdAt.toISOString()
      h?.events.distributions.push({
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        kind: r.kind,
        reversedAt,
        recordedAt,
      })
      h?.ownershipSales.push({
        date: r.date,
        sharesSold: num(r.sharesSold),
        reversedAt,
        recordedAt,
      })
    }
    return byHolding
  },
)

/** {@link loadHoldingEventsProgram}, for a caller that is not a program. */
export const loadHoldingEvents = (
  holdingIds: Array<string>,
): Promise<Map<string, LoadedHolding>> =>
  Effect.runPromise(loadHoldingEventsProgram(holdingIds))

/**
 * The book — every holding with its metrics and ownership, and the roll-up.
 * This is the one read behind Portfolio and Today; the roll-up and the
 * headline figures both surfaces print are `@spaces/core/portfolio/rollup`,
 * so neither can compute a total of its own.
 * - `omit`: holding ids left out of the rows and the roll-up alike, as
 *   though absent from the book (the MCP tools drop sensitive holdings).
 */
export const loadPortfolioProgram = Effect.fn('loadPortfolio')(function* (
  asOf?: string,
  opts?: { omit: ReadonlySet<string> },
) {
  const [base, rates, allRows] = yield* Effect.all(
    [
      baseCurrencyProgram(),
      loadFxRatesProgram(),
      portfolioQuery(() =>
        db
          .select({
            id: holding.id,
            companyId: holding.companyId,
            openedAt: holding.openedAt,
            companyName: entity.canonicalName,
            sensitive: entity.sensitive,
          })
          .from(holding)
          .innerJoin(entity, eq(entity.id, holding.companyId))
          .orderBy(asc(holding.openedAt)),
      ),
    ],
    { concurrency: 'unbounded' },
  )
  const rows =
    opts === undefined ? allRows : allRows.filter((r) => !opts.omit.has(r.id))
  // Rounds power the ownership ledger — one query for every company,
  // fetched alongside the events (independent queries, one round-trip).
  const companyIds = rows.map((r) => r.companyId)
  const [loaded, roundRows] = yield* Effect.all(
    [
      loadHoldingEventsProgram(rows.map((r) => r.id)),
      portfolioQuery(() =>
        companyIds.length > 0
          ? db
              .select({
                companyId: round.companyId,
                date: round.date,
                kind: round.kind,
                sharesOutstanding: round.sharesOutstanding,
              })
              .from(round)
              .where(inArray(round.companyId, companyIds))
              .orderBy(asc(round.date))
          : Promise.resolve([]),
      ),
    ],
    { concurrency: 'unbounded' },
  )
  const roundsByCompany = new Map<
    string,
    Array<{ date: string; kind: string; sharesOutstanding: number | null }>
  >()
  for (const r of roundRows) {
    const list = roundsByCompany.get(r.companyId) ?? []
    list.push({
      date: r.date,
      kind: r.kind,
      sharesOutstanding: num(r.sharesOutstanding),
    })
    roundsByCompany.set(r.companyId, list)
  }

  const empty: LoadedHolding = {
    events: { investments: [], marks: [], distributions: [] },
    ownershipInputs: [],
    ownershipSales: [],
  }
  const holdings = rows.map((r) => {
    const l = loaded.get(r.id) ?? empty
    return {
      ...r,
      metrics: holdingMetrics(l.events, {
        baseCurrency: base,
        fxRates: rates,
        asOf,
      }),
      ownership: ownership(
        l.ownershipInputs,
        roundsByCompany.get(r.companyId) ?? [],
        l.ownershipSales,
        asOf,
      ),
    }
  })

  return {
    baseCurrency: base,
    holdings,
    rollup: portfolioRollup(
      holdings.map((h) => ({
        id: h.id,
        events: (loaded.get(h.id) ?? empty).events,
        metrics: h.metrics,
      })),
      { baseCurrency: base, fxRates: rates, asOf },
    ),
  }
})

/** {@link loadPortfolioProgram}, for a caller that is not a program. */
export const loadPortfolio = (
  asOf?: string,
  opts?: { omit: ReadonlySet<string> },
) => Effect.runPromise(loadPortfolioProgram(asOf, opts))

/**
 * The tear-sheet read: every event, plus computed metrics and ownership.
 * With `asOf` the ledgers hold only what was dated by then, each original
 * with its correction beneath it; the pure libs still get every original
 * and apply the as-of day themselves.
 */
export const loadHoldingDetailProgram = Effect.fn('loadHoldingDetail')(
  function* (id: string, asOf?: string) {
    const row = (yield* portfolioQuery(() =>
      db
        .select({
          id: holding.id,
          companyId: holding.companyId,
          openedAt: holding.openedAt,
          companyName: entity.canonicalName,
        })
        .from(holding)
        .innerJoin(entity, eq(entity.id, holding.companyId))
        .where(eq(holding.id, id)),
    )).at(0)
    if (!row)
      return yield* new HoldingDetailNotFound({ message: 'Holding not found' })

    const [base, rates, invRows, markRows, distRows, roundRows] =
      yield* Effect.all(
        [
          baseCurrencyProgram(),
          loadFxRatesProgram(),
          portfolioQuery(() =>
            db
              .select()
              .from(investment)
              .where(eq(investment.holdingId, row.id))
              .orderBy(asc(investment.date)),
          ),
          portfolioQuery(() =>
            db
              .select()
              .from(mark)
              .where(eq(mark.holdingId, row.id))
              .orderBy(asc(mark.date)),
          ),
          portfolioQuery(() =>
            db
              .select()
              .from(distribution)
              .where(eq(distribution.holdingId, row.id))
              .orderBy(asc(distribution.date)),
          ),
          portfolioQuery(() =>
            db
              .select()
              .from(round)
              .where(eq(round.companyId, row.companyId))
              .orderBy(asc(round.date)),
          ),
        ],
        { concurrency: 'unbounded' },
      )

    const inv = partitionReversals(invRows)
    const mk = partitionReversals(markRows)
    const dist = partitionReversals(distRows)
    // What the ledgers show: an original goes with its correction, which
    // carries the original's date.
    const dated = <T extends { date: string }>(rows: Array<T>): Array<T> =>
      asOf === undefined ? rows : rows.filter((r) => r.date <= asOf)
    const shown = <T extends { date: string }>(part: {
      originals: Array<T>
      reversalOf: Map<string, T>
    }) => ({ originals: dated(part.originals), reversalOf: part.reversalOf })

    // The voiders, named once: the timeline says who struck each entry.
    const voiderIds = [
      ...new Set(
        [...inv.reversalOf, ...mk.reversalOf, ...dist.reversalOf].flatMap(
          ([, r]) => (r.createdBy === null ? [] : [r.createdBy]),
        ),
      ),
    ]
    const voiderRows =
      voiderIds.length > 0
        ? yield* portfolioQuery(() =>
            db
              .select({ id: user.id, name: user.name })
              .from(user)
              .where(inArray(user.id, voiderIds)),
          )
        : []
    const voiders = new Map(voiderRows.map((u) => [u.id, u.name]))
    const voidedBy = (createdBy: string | null): string | null =>
      createdBy === null ? null : (voiders.get(createdBy) ?? null)

    const events: HoldingEvents = {
      investments: inv.originals.map((r) => ({
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        reversedAt: reversedAtOf(inv.reversalOf, r.id),
        recordedAt: r.createdAt.toISOString(),
      })),
      marks: mk.originals.map((r) => ({
        date: r.date,
        fairValue: Number(r.fairValue),
        currency: r.currency,
        reversedAt: reversedAtOf(mk.reversalOf, r.id),
        recordedAt: r.createdAt.toISOString(),
      })),
      distributions: dist.originals.map((r) => ({
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        kind: r.kind,
        reversedAt: reversedAtOf(dist.reversalOf, r.id),
        recordedAt: r.createdAt.toISOString(),
      })),
    }

    return {
      ...row,
      metrics: holdingMetrics(events, {
        baseCurrency: base,
        fxRates: rates,
        asOf: asOf,
      }),
      ownership: ownership(
        inv.originals.map((r) => ({
          date: r.date,
          amount: Number(r.amount),
          instrument: r.instrument,
          shares: num(r.shares),
          cap: num(r.cap),
          reversedAt: reversedAtOf(inv.reversalOf, r.id),
          recordedAt: r.createdAt.toISOString(),
        })),
        roundRows.map((r) => ({
          date: r.date,
          kind: r.kind,
          sharesOutstanding: num(r.sharesOutstanding),
        })),
        ownershipSales(dist),
        asOf,
      ),
      rounds: dated(roundRows).map((r) => ({
        id: r.id,
        date: r.date,
        kind: r.kind,
        raised: num(r.raised),
        currency: r.currency,
        preMoney: num(r.preMoney),
        postMoney: num(r.postMoney),
        pricePerShare: num(r.pricePerShare),
        sharesOutstanding: num(r.sharesOutstanding),
      })),
      investments: withReversalsBeneath(shown(inv), voidedBy, (r) => ({
        id: r.id,
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        instrument: r.instrument,
        shares: num(r.shares),
        cap: num(r.cap),
        discount: num(r.discount),
        vehicle: r.vehicle,
        dealId: r.dealId,
        roundId: r.roundId,
        batchId: r.batchId,
      })),
      marks: withReversalsBeneath(shown(mk), voidedBy, (r) => ({
        id: r.id,
        date: r.date,
        fairValue: Number(r.fairValue),
        currency: r.currency,
        basis: r.basis,
        batchId: r.batchId,
      })),
      distributions: withReversalsBeneath(shown(dist), voidedBy, (r) => ({
        id: r.id,
        date: r.date,
        amount: Number(r.amount),
        currency: r.currency,
        kind: r.kind,
        sharesSold: num(r.sharesSold),
        pricePerShare: num(r.pricePerShare),
        batchId: r.batchId,
      })),
    }
  },
)

/** {@link loadHoldingDetailProgram}, for a caller that is not a program. */
export const loadHoldingDetail = (id: string, asOf?: string) =>
  Effect.runPromise(loadHoldingDetailProgram(id, asOf))
