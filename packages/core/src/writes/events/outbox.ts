import { Effect } from 'effect'
import { and, asc, eq, isNull, isNotNull, lt, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { domainEventOutbox, entity } from '@spaces/db/schema'
import { Enqueue, OutboxEnqueue } from '../../queue/enqueue'
import { dispatchStored } from './dispatch'

/**
 * The domain-event outbox: an event is written in the transaction that made
 * its change, and dispatched after commit by a drain that stamps
 * `dispatched_at`. Delivery is at least once: a drain that dies between the
 * enqueue and the stamp leaves the row for the next, and the dispatcher's
 * job ids (`outboxJobId`) make that second delivery enqueue nothing new.
 * - Two drains may read one row at once; the job ids make that harmless,
 *   so no row is locked across a dispatch.
 * - Sends go through `OutboxEnqueue`, which tells a refused job from a
 *   failed send: a failure fails the row's dispatch and leaves it owed.
 * - Rows go out in the order they were written (`created_at`, which
 *   `recordEvents` stamps per row, then id).
 */

/** How long a dispatched row is kept before the sweep prunes it. */
export const OUTBOX_KEEP_MS = 7 * 24 * 60 * 60 * 1000

/** The most rows one drain reads: the post-commit drain's bound. */
export const DRAIN_LIMIT = 50

/**
 * When the drain gives a row up: once it has failed `MAX_ATTEMPTS` times
 * and was written more than `GIVE_UP_AFTER_MS` ago. Every drain counts a
 * failure, the web's after each write as well as the sweep's, so the count
 * alone could run out inside a short queue outage; the age keeps a fresh
 * row owed through one. A row given up is stamped, logged as an error, and
 * pruned in turn.
 */
export const MAX_ATTEMPTS = 10
export const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000

/** What one drain did. */
export type DrainReport = {
  /** Rows dispatched and stamped. */
  readonly dispatched: number
  /** Rows whose dispatch failed and stay owed. */
  readonly failed: number
  /**
   * Rows stamped without a delivery: the record is gone, or the row ran out
   * of attempts.
   */
  readonly skipped: number
}

/** A row's failed dispatches so far, as `delivery.attempts` keeps them. */
const attemptsOf = sql<number>`coalesce((${domainEventOutbox.event} -> 'delivery' ->> 'attempts')::int, 0)`

/**
 * The owed rows, fewest failures first, then in write order: a row that
 * keeps failing goes behind the rest, so it never holds the head.
 */
const pending = (limit: number) =>
  Effect.tryPromise(() =>
    db
      .select({
        id: domainEventOutbox.id,
        event: domainEventOutbox.event,
        attempts: attemptsOf,
        old: sql<boolean>`${domainEventOutbox.createdAt} < now() - make_interval(secs => ${GIVE_UP_AFTER_MS / 1000})`,
      })
      .from(domainEventOutbox)
      .where(isNull(domainEventOutbox.dispatchedAt))
      .orderBy(
        asc(attemptsOf),
        asc(domainEventOutbox.createdAt),
        asc(domainEventOutbox.id),
      )
      .limit(limit),
  )

const stamp = (id: string) =>
  Effect.tryPromise(() =>
    db
      .update(domainEventOutbox)
      .set({ dispatchedAt: sql`now()` })
      .where(
        and(
          eq(domainEventOutbox.id, id),
          isNull(domainEventOutbox.dispatchedAt),
        ),
      ),
  )

/** One more failed dispatch on the row's `delivery.attempts`. */
const countFailure = (id: string) =>
  Effect.tryPromise(() =>
    db
      .update(domainEventOutbox)
      .set({
        event: sql`jsonb_set(${domainEventOutbox.event}, '{delivery}', coalesce(${domainEventOutbox.event} -> 'delivery', '{}'::jsonb) || jsonb_build_object('attempts', ${attemptsOf} + 1))`,
      })
      .where(
        and(
          eq(domainEventOutbox.id, id),
          isNull(domainEventOutbox.dispatchedAt),
        ),
      ),
  )

/** Whether the event's record still has a row; a merged one still does. */
const recordExists = (entityId: string) =>
  Effect.tryPromise(async () => {
    const found = await db
      .select({ id: entity.id })
      .from(entity)
      .where(eq(entity.id, entityId))
      .limit(1)
    return found.length > 0
  })

type Outcome = 'dispatched' | 'failed' | 'skipped'

/**
 * Dispatch the owed rows, at most `limit`, and stamp each one delivered.
 * - A row whose record was deleted is stamped and sends nothing: there is
 *   nothing left for a job to read.
 * - A row whose dispatch or stamp fails stays owed for the sweep, one
 *   attempt counted; past `MAX_ATTEMPTS` and a day old it is stamped and
 *   logged instead.
 * Never fails.
 */
export const drainOutbox = Effect.fn('drainOutbox')(function* (limit?: number) {
  const outbox = yield* OutboxEnqueue
  // The dispatcher's `Enqueue`, over the failing send: a failure is a defect
  // here, which fails the row's dispatch below and leaves it owed.
  const strict = Enqueue.of({
    enqueue: (queue, data, options) =>
      outbox.send(queue, data, options).pipe(Effect.orDie),
  })
  const rows = yield* pending(limit ?? DRAIN_LIMIT).pipe(
    Effect.catchCause((cause) =>
      Effect.logError('[events] outbox read failed', cause).pipe(Effect.as([])),
    ),
  )
  const counts = { dispatched: 0, failed: 0, skipped: 0 }
  for (const row of rows) {
    const { delivery, ...event } = row.event
    const deliver = Effect.gen(function* () {
      if (!(yield* recordExists(event.entityId))) {
        yield* Effect.logDebug(
          `[events] outbox: ${event.name} on ${event.entityId}, a deleted record; skipped`,
        )
        yield* stamp(row.id)
        const skipped: Outcome = 'skipped'
        return skipped
      }
      yield* dispatchStored(event, {
        eventId: row.id,
        ...(delivery?.autoEnrich === false ? { autoEnrich: false } : {}),
        ...(delivery?.writer === undefined ? {} : { writer: delivery.writer }),
      }).pipe(Effect.provideService(Enqueue, strict))
      yield* stamp(row.id)
      const done: Outcome = 'dispatched'
      return done
    })
    const outcome = yield* deliver.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const last = row.attempts + 1 >= MAX_ATTEMPTS && row.old
          yield* Effect.logError(
            last
              ? `[events] outbox: ${event.name} on ${event.entityId} failed ${String(row.attempts + 1)} times over a day; given up`
              : '[events] outbox dispatch failed',
            cause,
          )
          const after: Outcome = last ? 'skipped' : 'failed'
          yield* (last ? stamp(row.id) : countFailure(row.id)).pipe(
            Effect.catchCause((c) =>
              Effect.logError('[events] outbox write failed', c),
            ),
          )
          return after
        }),
      ),
    )
    counts[outcome]++
  }
  const report: DrainReport = counts
  return report
})

/** Delete dispatched rows older than `OUTBOX_KEEP_MS`; answers how many. */
export const pruneOutbox = Effect.fn('pruneOutbox')(function* (now: Date) {
  const cutoff = new Date(now.getTime() - OUTBOX_KEEP_MS)
  const gone = yield* Effect.tryPromise(() =>
    db
      .delete(domainEventOutbox)
      .where(
        and(
          isNotNull(domainEventOutbox.dispatchedAt),
          lt(domainEventOutbox.dispatchedAt, cutoff),
        ),
      )
      .returning({ id: domainEventOutbox.id }),
  )
  return gone.length
})

/**
 * Whether a sweep at `now` has anything to do, so the minute tick can skip
 * an idle sweep before it opens a ledger row:
 * - a row still owed: one read on the partial index of undispatched rows;
 * - at the top of each UTC hour only, a dispatched row past its keep. No
 *   index covers dispatched rows, so that read scans the table (at most
 *   seven days of events); once an hour keeps the scan off every minute,
 *   and a prune lands within the hour.
 */
export const outboxHasWork = Effect.fn('outboxHasWork')(function* (now: Date) {
  const owed = yield* Effect.tryPromise(() =>
    db
      .select({ id: domainEventOutbox.id })
      .from(domainEventOutbox)
      .where(isNull(domainEventOutbox.dispatchedAt))
      .limit(1),
  )
  if (owed.length > 0) return true
  if (now.getUTCMinutes() !== 0) return false
  const cutoff = new Date(now.getTime() - OUTBOX_KEEP_MS)
  const stale = yield* Effect.tryPromise(() =>
    db
      .select({ id: domainEventOutbox.id })
      .from(domainEventOutbox)
      .where(lt(domainEventOutbox.dispatchedAt, cutoff))
      .limit(1),
  )
  return stale.length > 0
})

/** The sweep's batch: more than a post-commit drain, still bounded. */
export const SWEEP_LIMIT = 500

/**
 * The worker's minute sweep: every row left behind, in batches, then the
 * prune. Stops at a batch that settled nothing, so a row that keeps
 * failing waits for the next minute instead of spinning this one.
 */
export const sweepOutbox = Effect.fn('sweepOutbox')(function* (now: Date) {
  let dispatched = 0
  let failed = 0
  let skipped = 0
  for (;;) {
    const batch = yield* drainOutbox(SWEEP_LIMIT)
    dispatched += batch.dispatched
    failed += batch.failed
    skipped += batch.skipped
    const settled = batch.dispatched + batch.skipped
    if (settled === 0 || settled + batch.failed < SWEEP_LIMIT) break
  }
  const pruned = yield* pruneOutbox(now).pipe(
    Effect.catchCause((cause) =>
      Effect.logError('[events] outbox prune failed', cause).pipe(Effect.as(0)),
    ),
  )
  return { dispatched, failed, skipped, pruned }
})
