import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import type { db as Db } from '@spaces/db'

type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0]

/**
 * The void flow against the test database. Asserted: the original is neither updated
 * nor deleted, the compensating row is an exact negative citing it, both
 * refusals answer by name, the partial unique index refuses the double void
 * at the database by constraint name, and a batch refuses whole.
 * Dynamic imports: `@spaces/db` builds its pool from `DATABASE_URL` at import
 * time, and the setup file rewrites it per file.
 */

/** drizzle wraps the driver error; the SQLSTATE is one or more hops down. */
function pgErrorOf(
  error: unknown,
): { code: string | undefined; constraint: string | undefined } | undefined {
  let cursor: unknown = error
  while (cursor instanceof Error) {
    if ('code' in cursor && typeof cursor.code === 'string') {
      const e: { code?: unknown; constraint?: unknown } = cursor
      return {
        code: typeof e.code === 'string' ? e.code : undefined,
        constraint: typeof e.constraint === 'string' ? e.constraint : undefined,
      }
    }
    cursor = cursor.cause
  }
  return undefined
}

/**
 * Lose a race on purpose: `plant` writes a reversal inside a transaction that
 * stays open until `contender` — started inside it, not awaited — is parked
 * on that transaction's lock, then commits. The contender passed its own
 * read before the planted row was visible, so only the unique index can
 * refuse it. Resolves to the contender's typed failure, or 'resolved'.
 */
async function loseRaceTo(
  plant: (tx: Tx) => Promise<unknown>,
  contender: () => Effect.Effect<unknown, unknown>,
): Promise<unknown> {
  const { db } = await import('@spaces/db')
  const { sql } = await import('drizzle-orm')
  let outcome: Promise<unknown> = Promise.resolve('not started')
  await db.transaction(async (tx) => {
    await plant(tx)
    const contest = { settled: false }
    outcome = Effect.runPromise(
      Effect.match(contender(), {
        onFailure: (e): unknown => e,
        onSuccess: (): unknown => 'resolved',
      }),
    ).finally(() => {
      contest.settled = true
    })
    // Poll for the condition, not a guessed delay: another backend waiting
    // on this transaction's id is the contender blocked on the index entry.
    // A contender that settled without parking never will; its outcome is
    // the answer, and the open transaction must not outlive the test.
    while (!contest.settled) {
      const waiting = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_locks
            where not granted and locktype = 'transactionid'
              and transactionid = pg_current_xact_id()::xid`,
      )
      if ((waiting.rows.at(0)?.n ?? 0) > 0) break
      await new Promise((r) => setTimeout(r, 5))
    }
  })
  return outcome
}

async function actorId(): Promise<string> {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const [actor] = await db.select({ id: user.id }).from(user).limit(1)
  expect(actor).toBeTruthy()
  return actor.id
}

/** One company, one holding — the anchor everything else hangs off. */
async function buildHolding(tag: string) {
  const { db } = await import('@spaces/db')
  const { company, entity } = await import('@spaces/db/schema')
  const { holding } = await import('@spaces/db/schema/portfolio')

  const actor = await actorId()
  const [co] = await db
    .insert(entity)
    .values({ kind: 'company', canonicalName: `Voidable ${tag}` })
    .returning({ id: entity.id })
  await db.insert(company).values({ entityId: co.id })
  const [h] = await db
    .insert(holding)
    .values({ companyId: co.id, openedAt: '2022-01-01', createdBy: actor })
    .returning({ id: holding.id })
  return { actor, companyId: co.id, holdingId: h.id }
}

async function addMarkRow(
  holdingId: string,
  actor: string,
  fairValue: string,
  date: string,
  batchId?: string,
) {
  const { db } = await import('@spaces/db')
  const { mark } = await import('@spaces/db/schema/portfolio')
  const [row] = await db
    .insert(mark)
    .values({
      holdingId,
      date,
      fairValue,
      currency: 'USD',
      basis: 'manual',
      createdBy: actor,
      batchId,
    })
    .returning()
  return row
}

describe('voidLedgerEventProgram', () => {
  it('appends an exact negative citing the original, and never touches it', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '750000.0000',
      '2024-03-01',
    )

    const { reversalId } = await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )

    // The original, byte for byte what it was — no UPDATE, no DELETE.
    const after = (
      await db.select().from(mark).where(eq(mark.id, original.id))
    ).at(0)
    expect(after).toEqual(original)

    const reversal = (
      await db.select().from(mark).where(eq(mark.id, reversalId))
    ).at(0)
    expect(reversal).toBeTruthy()
    if (!reversal) return
    expect(reversal.reversesId).toBe(original.id)
    expect(Number(reversal.fairValue)).toBe(-Number(original.fairValue))
    // The original's date, so the pair cancels at every as-of on or after it.
    expect(reversal.date).toBe(original.date)
    expect(reversal.createdBy).toBe(built.actor)
    expect(reversal.batchId).toBeNull()
    expect(reversal.createdAt.getTime()).toBeGreaterThanOrEqual(
      original.createdAt.getTime(),
    )
  })

  it('negates shares on an investment and keeps the terms', async () => {
    const { db } = await import('@spaces/db')
    const { investment } = await import('@spaces/db/schema/portfolio')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const [original] = await db
      .insert(investment)
      .values({
        holdingId: built.holdingId,
        date: '2023-01-01',
        amount: '250000.0000',
        currency: 'USD',
        instrument: 'priced',
        shares: '400000.0000',
        cap: '5000000.0000',
        createdBy: built.actor,
      })
      .returning()

    const { reversalId } = await Effect.runPromise(
      voidLedgerEventProgram(built.actor, {
        table: 'investment',
        id: original.id,
      }),
    )
    const reversal = (
      await db.select().from(investment).where(eq(investment.id, reversalId))
    ).at(0)
    expect(reversal).toBeTruthy()
    if (!reversal) return
    expect(Number(reversal.amount)).toBe(-250_000)
    expect(Number(reversal.shares)).toBe(-400_000)
    // A cap is a term, not a quantity: the negated amount over the same cap
    // is what cancels the implied %.
    expect(reversal.cap).toBe(original.cap)
    expect(reversal.instrument).toBe(original.instrument)
  })

  it('writes one activity line naming the verb', async () => {
    const { db } = await import('@spaces/db')
    const { activity } = await import('@spaces/db/schema/activity')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '100.0000',
      '2024-01-01',
    )
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )
    const rows = await db
      .select({ verb: activity.verb })
      .from(activity)
      .where(eq(activity.subjectEntityId, built.companyId))
    expect(rows.map((r) => r.verb)).toContain('mark.voided')
  })

  it('refuses a second void by name', async () => {
    const { voidLedgerEventProgram, AlreadyReversed, ledgerVoidMessage } =
      await import('./reverse')
    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '100.0000',
      '2024-01-01',
    )
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )
    const failure = await Effect.runPromise(
      Effect.flip(
        voidLedgerEventProgram(built.actor, {
          table: 'mark',
          id: original.id,
        }),
      ),
    )
    expect(failure).toBeInstanceOf(AlreadyReversed)
    expect(ledgerVoidMessage(failure)).toBe('This mark has already been voided')
  })

  it('refuses to reverse a reversal by name', async () => {
    const { voidLedgerEventProgram, CannotReverseReversal, ledgerVoidMessage } =
      await import('./reverse')
    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '100.0000',
      '2024-01-01',
    )
    const { reversalId } = await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )
    const failure = await Effect.runPromise(
      Effect.flip(
        voidLedgerEventProgram(built.actor, {
          table: 'mark',
          id: reversalId,
        }),
      ),
    )
    expect(failure).toBeInstanceOf(CannotReverseReversal)
    expect(ledgerVoidMessage(failure)).toBe(
      'A reversal cannot be reversed — it is the correction',
    )
  })

  it('the database refuses the double void too, by constraint name', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '100.0000',
      '2024-01-01',
    )
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )

    // The check the program makes is not the only guard: a second reversal
    // inserted behind its back — which is what two concurrent voids are —
    // is refused by the partial unique index.
    const raw = await db
      .insert(mark)
      .values({
        holdingId: built.holdingId,
        date: '2024-01-01',
        fairValue: '-100.0000',
        currency: 'USD',
        basis: 'manual',
        reversesId: original.id,
        createdBy: built.actor,
      })
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      )
    expect(raw?.code).toBe('23505')
    expect(raw?.constraint).toBe('mark_reverses_unique')
  })

  it('the unique index is partial — many live rows keep a null reverses_id', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq, and, isNull } = await import('drizzle-orm')
    const built = await buildHolding(randomUUID().slice(0, 8))
    for (const [i, v] of ['1.0000', '2.0000', '3.0000'].entries()) {
      await addMarkRow(built.holdingId, built.actor, v, `2024-0${i + 1}-01`)
    }
    // A non-partial unique index would have refused the second of these.
    const live = await db
      .select({ id: mark.id })
      .from(mark)
      .where(and(eq(mark.holdingId, built.holdingId), isNull(mark.reversesId)))
    expect(live.length).toBe(3)
  })

  it('a void that loses a race to another is refused as already voided', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerEventProgram, AlreadyReversed, ledgerVoidMessage } =
      await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const original = await addMarkRow(
      built.holdingId,
      built.actor,
      '100.0000',
      '2024-01-01',
    )
    const failure = await loseRaceTo(
      (tx) =>
        tx.insert(mark).values({
          holdingId: built.holdingId,
          date: '2024-01-01',
          fairValue: '-100.0000',
          currency: 'USD',
          basis: 'manual',
          reversesId: original.id,
          createdBy: built.actor,
        }),
      () =>
        voidLedgerEventProgram(built.actor, { table: 'mark', id: original.id }),
    )
    expect(failure).toBeInstanceOf(AlreadyReversed)
    if (!(failure instanceof AlreadyReversed)) return
    expect(ledgerVoidMessage(failure)).toBe('This mark has already been voided')

    const reversals = await db
      .select({ id: mark.id })
      .from(mark)
      .where(eq(mark.reversesId, original.id))
    expect(reversals).toHaveLength(1)
  })
})

describe('voidLedgerBatchProgram', () => {
  it('voids every event sharing a batch id, in one transaction', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq, isNotNull, and } = await import('drizzle-orm')
    const { voidLedgerBatchProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const batchId = randomUUID()
    for (const [i, value] of ['10.0000', '20.0000', '30.0000'].entries()) {
      await addMarkRow(
        built.holdingId,
        built.actor,
        value,
        `2024-0${i + 1}-01`,
        batchId,
      )
    }

    const { reversed } = await Effect.runPromise(
      voidLedgerBatchProgram(built.actor, batchId),
    )
    expect(reversed).toBe(3)

    const reversals = await db
      .select({ fairValue: mark.fairValue })
      .from(mark)
      .where(
        and(eq(mark.holdingId, built.holdingId), isNotNull(mark.reversesId)),
      )
    expect(
      reversals.map((r) => Number(r.fairValue)).sort((a, b) => a - b),
    ).toEqual([-30, -20, -10])
  })

  it('refuses the whole batch when one member is already voided, writing nothing', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerBatchProgram, voidLedgerEventProgram, AlreadyReversed } =
      await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const batchId = randomUUID()
    const planted = []
    for (const [i, value] of ['10.0000', '20.0000', '30.0000'].entries()) {
      planted.push(
        await addMarkRow(
          built.holdingId,
          built.actor,
          value,
          `2024-0${i + 1}-01`,
          batchId,
        ),
      )
    }
    // The middle one is already voided.
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, {
        table: 'mark',
        id: planted[1].id,
      }),
    )
    const rowsBefore = await db
      .select({ id: mark.id })
      .from(mark)
      .where(eq(mark.holdingId, built.holdingId))

    const failure = await Effect.runPromise(
      Effect.flip(voidLedgerBatchProgram(built.actor, batchId)),
    )
    expect(failure).toBeInstanceOf(AlreadyReversed)

    const rowsAfter = await db
      .select({ id: mark.id })
      .from(mark)
      .where(eq(mark.holdingId, built.holdingId))
    // Not one new row: partial is not an outcome.
    expect(rowsAfter.length).toBe(rowsBefore.length)
  })

  it('a batch that loses a race to one member’s void is refused whole', async () => {
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq } = await import('drizzle-orm')
    const { voidLedgerBatchProgram, AlreadyReversed } =
      await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const batchId = randomUUID()
    // The raced member is written second, so the batch has already
    // appended the other's reversal when the index refuses it.
    const other = await addMarkRow(
      built.holdingId,
      built.actor,
      '10.0000',
      '2024-01-01',
      batchId,
    )
    const raced = await addMarkRow(
      built.holdingId,
      built.actor,
      '20.0000',
      '2024-02-01',
      batchId,
    )
    const failure = await loseRaceTo(
      (tx) =>
        tx.insert(mark).values({
          holdingId: built.holdingId,
          date: '2024-02-01',
          fairValue: '-20.0000',
          currency: 'USD',
          basis: 'manual',
          reversesId: raced.id,
          createdBy: built.actor,
        }),
      () => voidLedgerBatchProgram(built.actor, batchId),
    )
    expect(failure).toBeInstanceOf(AlreadyReversed)

    // The other member's reversal was written before the refusal: rolled back.
    const otherReversals = await db
      .select({ id: mark.id })
      .from(mark)
      .where(eq(mark.reversesId, other.id))
    expect(otherReversals).toHaveLength(0)
    const racedReversals = await db
      .select({ id: mark.id })
      .from(mark)
      .where(eq(mark.reversesId, raced.id))
    expect(racedReversals).toHaveLength(1)
  })

  it('refuses an empty batch by name', async () => {
    const { voidLedgerBatchProgram, LedgerBatchEmpty, ledgerVoidMessage } =
      await import('./reverse')
    const failure = await Effect.runPromise(
      Effect.flip(voidLedgerBatchProgram(await actorId(), randomUUID())),
    )
    expect(failure).toBeInstanceOf(LedgerBatchEmpty)
    expect(ledgerVoidMessage(failure)).toBe(
      'Nothing left to void in that batch',
    )
  })
})

describe('the loader contract', () => {
  it('hands the pure libs originals only, stamped with reversedAt, and renders the pair', async () => {
    const { loadHoldingDetail } = await import('./detail')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    const kept = await addMarkRow(
      built.holdingId,
      built.actor,
      '300.0000',
      '2023-01-01',
    )
    const voided = await addMarkRow(
      built.holdingId,
      built.actor,
      '750000.0000',
      '2024-01-01',
    )
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: voided.id }),
    )

    const detail = await loadHoldingDetail(built.holdingId)

    // Three rows on the timeline: two originals and the correction, the
    // correction immediately beneath the entry it voids.
    expect(detail.marks.length).toBe(3)
    expect(detail.marks.map((m) => m.id)).toEqual([
      kept.id,
      voided.id,
      detail.marks[2].id,
    ])
    expect(detail.marks[0].reversedAt).toBeNull()
    expect(detail.marks[1].reversedAt).not.toBeNull()
    expect(detail.marks[2].reversesId).toBe(voided.id)
    expect(detail.marks[2].voidedOn).toBe(new Date().toISOString().slice(0, 10))
    // Who voided it, by name.
    expect(typeof detail.marks[2].voidedBy).toBe('string')

    // The metrics the pure libs computed: the fat mark is gone.
    expect(detail.metrics.ok).toBe(true)
    if (!detail.metrics.ok) return
    expect(detail.metrics.metrics.lastMarkDate).toBe('2023-01-01')
    expect(detail.metrics.metrics.unrealized).toBe(300)
  })

  it('an as-of date before an event hides its rows, its correction with it', async () => {
    const { loadHoldingDetail } = await import('./detail')
    const { db } = await import('@spaces/db')
    const { distribution, investment, round } =
      await import('@spaces/db/schema/portfolio')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    // One voided mark on each side of the as-of day.
    const early = await addMarkRow(
      built.holdingId,
      built.actor,
      '300.0000',
      '2023-01-01',
    )
    const late = await addMarkRow(
      built.holdingId,
      built.actor,
      '750000.0000',
      '2024-01-01',
    )
    for (const m of [early, late])
      await Effect.runPromise(
        voidLedgerEventProgram(built.actor, { table: 'mark', id: m.id }),
      )
    // And a check, a distribution and a round after it.
    await db.insert(investment).values({
      holdingId: built.holdingId,
      date: '2024-02-01',
      amount: '100000',
      currency: 'USD',
      instrument: 'priced',
      createdBy: built.actor,
    })
    await db.insert(distribution).values({
      holdingId: built.holdingId,
      date: '2024-03-01',
      amount: '5000',
      currency: 'USD',
      kind: 'dividend',
      createdBy: built.actor,
    })
    await db.insert(round).values({
      companyId: built.companyId,
      date: '2024-02-01',
      kind: 'Seed',
      createdBy: built.actor,
    })

    const all = await loadHoldingDetail(built.holdingId)
    expect(all.marks.map((m) => m.reversesId)).toEqual([
      null,
      early.id,
      null,
      late.id,
    ])
    expect(all.investments).toHaveLength(1)
    expect(all.distributions).toHaveLength(1)
    expect(all.rounds).toHaveLength(1)

    const then = await loadHoldingDetail(built.holdingId, '2023-06-30')
    // The early mark and its correction stand; the late pair is not yet.
    expect(then.marks).toHaveLength(2)
    expect(then.marks.map((m) => m.id)).not.toContain(late.id)
    expect(then.marks[0].id).toBe(early.id)
    expect(then.marks[0].reversedAt).not.toBeNull()
    expect(then.marks[1].reversesId).toBe(early.id)
    expect(then.investments).toEqual([])
    expect(then.distributions).toEqual([])
    expect(then.rounds).toEqual([])
    // The pure libs still read every original against the day: the void
    // was written after it, so the early mark was the value then.
    expect(then.metrics.ok).toBe(true)
    if (!then.metrics.ok) return
    expect(then.metrics.metrics.costBasis).toBe(0)
    expect(then.metrics.metrics.lastMarkDate).toBe('2023-01-01')
  })

  it('ownership counts the shares sold, and a voided sale stops counting', async () => {
    const { loadHoldingDetail, loadPortfolio } = await import('./detail')
    const { db } = await import('@spaces/db')
    const { distribution, investment, round } =
      await import('@spaces/db/schema/portfolio')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    await db.insert(investment).values({
      holdingId: built.holdingId,
      date: '2023-01-01',
      amount: '100000',
      currency: 'USD',
      instrument: 'priced',
      shares: '10000',
      createdBy: built.actor,
    })
    await db.insert(round).values({
      companyId: built.companyId,
      date: '2023-01-01',
      kind: 'Seed',
      sharesOutstanding: '1000000',
      createdBy: built.actor,
    })
    const [secondary] = await db
      .insert(distribution)
      .values({
        holdingId: built.holdingId,
        date: '2024-01-01',
        amount: '20000',
        currency: 'USD',
        kind: 'secondary',
        sharesSold: '4000',
        createdBy: built.actor,
      })
      .returning()
    // A dividend carries no shares sold and changes nothing.
    await db.insert(distribution).values({
      holdingId: built.holdingId,
      date: '2024-02-01',
      amount: '500',
      currency: 'USD',
      kind: 'dividend',
      createdBy: built.actor,
    })

    const sold = await loadHoldingDetail(built.holdingId)
    expect(sold.ownership).toEqual({
      kind: 'actual',
      history: [
        {
          date: '2023-01-01',
          roundKind: 'Seed',
          ourShares: 10_000,
          sharesOutstanding: 1_000_000,
          pct: 0.01,
        },
        {
          date: '2024-01-01',
          roundKind: 'sale',
          ourShares: 6_000,
          sharesOutstanding: 1_000_000,
          pct: 0.006,
        },
      ],
      currentPct: 0.006,
    })
    const book = await loadPortfolio()
    const row = book.holdings.find((h) => h.id === built.holdingId)
    expect(row?.ownership).toEqual(sold.ownership)

    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, {
        table: 'distribution',
        id: secondary.id,
      }),
    )
    const voided = await loadHoldingDetail(built.holdingId)
    expect(voided.ownership).toMatchObject({ currentPct: 0.01 })
    const bookAfter = await loadPortfolio()
    expect(
      bookAfter.holdings.find((h) => h.id === built.holdingId)?.ownership,
    ).toEqual(voided.ownership)
    // At a day before the void was written, the sale still stood.
    const asOfThen = await loadHoldingDetail(built.holdingId, '2024-06-30')
    expect(asOfThen.ownership).toMatchObject({ currentPct: 0.006 })
    const bookThen = await loadPortfolio('2024-06-30')
    expect(
      bookThen.holdings.find((h) => h.id === built.holdingId)?.ownership,
    ).toEqual(asOfThen.ownership)
  })

  /**
   * Two marks on one day with explicit recording instants, inserted in the
   * given physical order. Writing the later-recorded one first is what puts
   * the older mark last in an unordered read.
   */
  async function sameDayMarks(order: 'later first' | 'earlier first') {
    const { db } = await import('@spaces/db')
    const { investment, mark } = await import('@spaces/db/schema/portfolio')
    const built = await buildHolding(randomUUID().slice(0, 8))
    await db.insert(investment).values({
      holdingId: built.holdingId,
      date: '2022-01-01',
      amount: '100',
      currency: 'USD',
      instrument: 'priced',
      createdBy: built.actor,
    })
    const write = async (fairValue: string, createdAt: string) =>
      (
        await db
          .insert(mark)
          .values({
            holdingId: built.holdingId,
            date: '2024-01-01',
            fairValue,
            currency: 'USD',
            basis: 'manual',
            createdBy: built.actor,
            createdAt: new Date(createdAt),
          })
          .returning()
      ).at(0)
    const writeEarlier = () => write('200', '2024-03-01T10:00:00Z')
    const writeLater = () => write('300', '2024-03-02T10:00:00Z')
    const laterRow = order === 'later first' ? await writeLater() : undefined
    const earlierRow = await writeEarlier()
    const later = laterRow ?? (await writeLater())
    if (!earlierRow || !later) throw new Error('marks not written')
    return { ...built, earlier: earlierRow, later }
  }

  async function unrealizedBoth(holdingId: string) {
    const { loadHoldingDetail, loadPortfolio } = await import('./detail')
    const detail = await loadHoldingDetail(holdingId)
    const row = (await loadPortfolio()).holdings.find((h) => h.id === holdingId)
    return {
      detail: detail.metrics.ok ? detail.metrics.metrics.unrealized : null,
      book: row?.metrics.ok ? row.metrics.metrics.unrealized : null,
    }
  }

  it('of two marks on one day, the one recorded last is the value', async () => {
    const built = await sameDayMarks('later first')
    expect(await unrealizedBoth(built.holdingId)).toEqual({
      detail: 300,
      book: 300,
    })
  })

  it('the same-day answer does not depend on physical insertion order', async () => {
    const answers = []
    const orders: Array<'later first' | 'earlier first'> = [
      'later first',
      'earlier first',
    ]
    for (const order of orders) {
      const built = await sameDayMarks(order)
      answers.push(await unrealizedBoth(built.holdingId))
    }
    expect(answers).toEqual([
      { detail: 300, book: 300 },
      { detail: 300, book: 300 },
    ])
  })

  it('the timeline lists same-day marks in recording order', async () => {
    const { loadHoldingDetail } = await import('./detail')
    const built = await sameDayMarks('later first')
    const detail = await loadHoldingDetail(built.holdingId)
    expect(detail.marks.map((m) => m.id)).toEqual([
      built.earlier.id,
      built.later.id,
    ])
  })

  it('voiding the later of two same-day marks hands the value back', async () => {
    const { voidLedgerEventProgram } = await import('./reverse')
    const built = await sameDayMarks('earlier first')
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, {
        table: 'mark',
        id: built.later.id,
      }),
    )
    expect(await unrealizedBoth(built.holdingId)).toEqual({
      detail: 200,
      book: 200,
    })
  })

  it('an as-of date before the void still sees the original', async () => {
    const { loadHoldingDetail } = await import('./detail')
    const { db } = await import('@spaces/db')
    const { mark } = await import('@spaces/db/schema/portfolio')
    const { eq, isNotNull, and } = await import('drizzle-orm')
    const { voidLedgerEventProgram } = await import('./reverse')

    const built = await buildHolding(randomUUID().slice(0, 8))
    await addMarkRow(built.holdingId, built.actor, '300.0000', '2023-01-01')
    const voided = await addMarkRow(
      built.holdingId,
      built.actor,
      '750000.0000',
      '2024-01-01',
    )
    await Effect.runPromise(
      voidLedgerEventProgram(built.actor, { table: 'mark', id: voided.id }),
    )
    // Back-date the void so "before it" is a date that exists.
    await db
      .update(mark)
      .set({ createdAt: new Date('2025-03-04T11:20:00.000Z') })
      .where(
        and(eq(mark.holdingId, built.holdingId), isNotNull(mark.reversesId)),
      )

    const before = await loadHoldingDetail(built.holdingId, '2024-06-30')
    expect(before.metrics.ok).toBe(true)
    if (!before.metrics.ok) return
    expect(before.metrics.metrics.lastMarkDate).toBe('2024-01-01')
    expect(before.metrics.metrics.unrealized).toBe(750_000)

    const after = await loadHoldingDetail(built.holdingId, '2025-06-30')
    expect(after.metrics.ok).toBe(true)
    if (!after.metrics.ok) return
    expect(after.metrics.metrics.lastMarkDate).toBe('2023-01-01')
  })
})

describe('the ledger against a raw SUM, in every order', () => {
  type Op = 'check' | 'payout' | 'voidCheck' | 'voidPayout'

  /** Every order of the four writes in which a void follows its entry. */
  function orders(): Array<Array<Op>> {
    const all: Array<Op> = ['check', 'payout', 'voidCheck', 'voidPayout']
    const out: Array<Array<Op>> = []
    const walk = (done: Array<Op>, left: Array<Op>) => {
      if (left.length === 0) out.push(done)
      for (const op of left) {
        if (op === 'voidCheck' && !done.includes('check')) continue
        if (op === 'voidPayout' && !done.includes('payout')) continue
        walk(
          [...done, op],
          left.filter((o) => o !== op),
        )
      }
    }
    walk([], all)
    return out
  }

  it('cost basis and realized equal the table sums after every step, and a second void changes nothing', async () => {
    const { db } = await import('@spaces/db')
    const { distribution, investment } =
      await import('@spaces/db/schema/portfolio')
    const { eq, sql } = await import('drizzle-orm')
    const { loadHoldingDetail } = await import('./detail')
    const { addDistributionProgram, addInvestmentProgram } =
      await import('./write')
    const { voidLedgerEventProgram, AlreadyReversed } =
      await import('./reverse')

    const sums = async (holdingId: string) => {
      const inv = await db
        .select({ total: sql<string>`coalesce(sum(${investment.amount}), 0)` })
        .from(investment)
        .where(eq(investment.holdingId, holdingId))
      const dist = await db
        .select({
          total: sql<string>`coalesce(sum(${distribution.amount}), 0)`,
        })
        .from(distribution)
        .where(eq(distribution.holdingId, holdingId))
      return {
        costBasis: Number(inv.at(0)?.total),
        realized: Number(dist.at(0)?.total),
      }
    }
    const read = async (holdingId: string) => {
      const d = await loadHoldingDetail(holdingId)
      if (!d.metrics.ok) throw new Error('the holding did not price')
      return {
        costBasis: d.metrics.metrics.costBasis,
        realized: d.metrics.metrics.realized,
      }
    }

    const all = orders()
    expect(all).toHaveLength(6)
    for (const order of all) {
      const built = await buildHolding(randomUUID().slice(0, 8))
      // A standing cheque keeps the holding priced through every step.
      await Effect.runPromise(
        addInvestmentProgram({
          companyId: built.companyId,
          date: '2023-01-01',
          amount: 1000.5,
          currency: 'USD',
          instrument: 'priced',
          actorId: built.actor,
        }),
      )
      const ids = { check: '', payout: '' }
      for (const op of order) {
        if (op === 'check')
          ids.check = (
            await Effect.runPromise(
              addInvestmentProgram({
                companyId: built.companyId,
                date: '2023-06-01',
                amount: 250.25,
                currency: 'USD',
                instrument: 'priced',
                actorId: built.actor,
              }),
            )
          ).id
        if (op === 'payout')
          ids.payout = (
            await Effect.runPromise(
              addDistributionProgram({
                holdingId: built.holdingId,
                date: '2024-01-01',
                amount: 75.75,
                currency: 'USD',
                kind: 'dividend',
                actorId: built.actor,
              }),
            )
          ).id
        if (op === 'voidCheck')
          await Effect.runPromise(
            voidLedgerEventProgram(built.actor, {
              table: 'investment',
              id: ids.check,
            }),
          )
        if (op === 'voidPayout')
          await Effect.runPromise(
            voidLedgerEventProgram(built.actor, {
              table: 'distribution',
              id: ids.payout,
            }),
          )
        expect(await read(built.holdingId), order.join(' → ')).toEqual(
          await sums(built.holdingId),
        )
      }
      // Every order ends where it began: the standing cheque alone.
      expect(await read(built.holdingId)).toEqual({
        costBasis: 1000.5,
        realized: 0,
      })
      const voided: Array<['investment' | 'distribution', string]> = [
        ['investment', ids.check],
        ['distribution', ids.payout],
      ]
      for (const [table, id] of voided) {
        const again = await Effect.runPromise(
          Effect.flip(voidLedgerEventProgram(built.actor, { table, id })),
        )
        expect(again).toBeInstanceOf(AlreadyReversed)
      }
      expect(await sums(built.holdingId)).toEqual({
        costBasis: 1000.5,
        realized: 0,
      })
    }
  })
})
