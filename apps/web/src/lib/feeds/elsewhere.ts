import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  lt,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { feed, feedItem, feedSpace, space } from '@spaces/db/schema'
import { listFeedSourcesProgram } from './sources'
import type { FeedSource } from './sources'

/**
 * Feeds where a person already looks: a space's newest headlines and its
 * feeds for the space page's lanes, and Today's one line. Outside
 * `lib/server/` so tests call the programs without a request.
 */

export class ElsewhereFailed extends Schema.TaggedError<ElsewhereFailed>()(
  'ElsewhereFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.headlines
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ElsewhereFailed({ cause }),
  })

/**
 * How many of each feed's headlines a space's What's moving holds: a busy
 * feed never pushes out the space's own news.
 */
export const SPACE_HEADLINES_MAX = 2

/**
 * A headline as a space's What's moving lists it: the story over its source
 * and the lead of its summary.
 */
export type SpaceHeadline = {
  readonly id: string
  readonly feedId: string
  readonly feedName: string
  readonly title: string
  /** The summary's first paragraph; the row prints it on one line. */
  readonly summary: string | null
  /** The article, opened in a new tab. */
  readonly url: string | null
  readonly publishedAt: string
}

export type SpaceFeeds = {
  /**
   * The feeds tagged to the space or a space under it: newest story first,
   * a failing feed last.
   */
  readonly feeds: ReadonlyArray<FeedSource>
  /** Each feed's newest `SPACE_HEADLINES_MAX` headlines, newest first. */
  readonly headlines: ReadonlyArray<SpaceHeadline>
}

// A newer headline of the same feed, to keep each feed's newest few.
const newer = alias(feedItem, 'newer')

/** How many of its feed's headlines are newer than this one. */
const newerInFeed = db
  .select({ n: count() })
  .from(newer)
  .where(
    and(
      eq(newer.feedId, feedItem.feedId),
      sql`(${newer.publishedAt}, ${newer.id}) > (${feedItem.publishedAt}, ${feedItem.id})`,
    ),
  )

/** The summary's first paragraph: all a one-line row can print. */
const leadOf = (summary: string | null): string | null => {
  const lead =
    summary
      ?.split(/\n\s*\n/)
      .at(0)
      ?.trim() ?? ''
  return lead === '' ? null : lead
}

/**
 * The feeds of a space and its subspaces, and their newest headlines. The
 * subtree is the scope What's moving reads signals over, and the one the
 * Feeds page's space filter keeps.
 */
export const spaceFeedsProgram = Effect.fn('feeds.spaceFeeds')(function* (
  spaceId: string,
): Effect.fn.Return<SpaceFeeds, ElsewhereFailed> {
  const tagged = yield* query(() =>
    db
      .selectDistinct({ feedId: feedSpace.feedId })
      .from(feedSpace)
      .innerJoin(space, eq(space.entityId, feedSpace.spaceId))
      .where(
        sql`${space.path} <@ (select path from ${space} where entity_id = ${spaceId})`,
      ),
  )
  if (tagged.length === 0) return { feeds: [], headlines: [] }
  const ids = tagged.map((t) => t.feedId)
  const [sources, rows] = yield* Effect.all(
    [
      listFeedSourcesProgram().pipe(
        Effect.mapError((cause) => new ElsewhereFailed({ cause })),
      ),
      query(() =>
        db
          .select({
            id: feedItem.id,
            feedId: feedItem.feedId,
            feedName: feed.name,
            title: feedItem.title,
            summary: feedItem.summary,
            url: feedItem.url,
            publishedAt: feedItem.publishedAt,
          })
          .from(feedItem)
          .innerJoin(feed, eq(feed.id, feedItem.feedId))
          .where(
            and(
              inArray(feedItem.feedId, ids),
              lt(newerInFeed, SPACE_HEADLINES_MAX),
            ),
          )
          .orderBy(desc(feedItem.publishedAt), desc(feedItem.id)),
      ),
    ],
    { concurrency: 'unbounded' },
  )
  const mine = new Set(ids)
  return {
    feeds: sources
      .filter((s) => mine.has(s.id))
      .sort(
        (x, y) =>
          Number(x.state === 'failing') - Number(y.state === 'failing') ||
          (y.newestAt ?? '').localeCompare(x.newestAt ?? ''),
      ),
    headlines: rows.map((r) => ({
      ...r,
      summary: leadOf(r.summary),
      publishedAt: r.publishedAt.toISOString(),
    })),
  }
})

/** Today's line: how many headlines came in, and the feeds they came from. */
export type TodayHeadlines = {
  readonly count: number
  /** Feed names, the most headlines first. */
  readonly feeds: ReadonlyArray<string>
}

// The same feed's headlines, to ask whether one came in before another.
const earlier = alias(feedItem, 'earlier')

/**
 * Whether a headline came in after its feed's first fetch. One fetch stamps
 * every row it adds with the same `first_seen_at`, so the feed's earliest
 * stamp is its first fetch: the backfill a newly added feed brings with it,
 * which is not news. Derived on the read, so nothing is stored for it.
 * Once retention has deleted a whole first fetch, the feed's next fetch
 * reads as its first: a rare undercount, never an inflated one.
 */
const afterFirstFetch = exists(
  db
    .select({ one: sql`1` })
    .from(earlier)
    .where(
      and(
        eq(earlier.feedId, feedItem.feedId),
        lt(earlier.firstSeenAt, feedItem.firstSeenAt),
      ),
    ),
)

/**
 * Headlines first seen in `[from, to)` across every feed, leaving out each
 * feed's first fetch. The caller hands in the reader's day, from the
 * browser's clock.
 */
export const todayHeadlinesProgram = Effect.fn('feeds.todayHeadlines')(
  function* (
    from: Date,
    to: Date,
  ): Effect.fn.Return<TodayHeadlines, ElsewhereFailed> {
    const n = count()
    const rows = yield* query(() =>
      db
        .select({ name: feed.name, n })
        .from(feedItem)
        .innerJoin(feed, eq(feed.id, feedItem.feedId))
        .where(
          and(
            gte(feedItem.firstSeenAt, from),
            lt(feedItem.firstSeenAt, to),
            afterFirstFetch,
          ),
        )
        .groupBy(feed.id, feed.name)
        .orderBy(desc(n), asc(sql`lower(${feed.name})`)),
    )
    return {
      count: rows.reduce((sum, r) => sum + r.n, 0),
      feeds: rows.map((r) => r.name),
    }
  },
)
