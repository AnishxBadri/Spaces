import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { SQL, SQLWrapper } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { db as Database } from '@spaces/db'
import { space, standingLine, term, user } from '@spaces/db/schema'

/**
 * The one read of a live standing line, as a scalar subquery a reader drops
 * into its own select: `criteria: liveCriteria(space.entityId)`. Each rides
 * the partial unique index on its kind, so it costs one index probe per row.
 */

/** A space's live criteria text, or null when it has none. */
export const liveCriteria = (spaceId: SQLWrapper): SQL<string | null> =>
  sql<string | null>`(select ${standingLine.text} from ${standingLine}
    where ${standingLine.kind} = 'criteria'
      and ${standingLine.spaceId} = ${spaceId}
      and ${standingLine.endedAt} is null)`

/** A space's live criteria line's id, or null when it has none. */
export const liveCriteriaId = (spaceId: SQLWrapper): SQL<string | null> =>
  sql<string | null>`(select ${standingLine.id} from ${standingLine}
    where ${standingLine.kind} = 'criteria'
      and ${standingLine.spaceId} = ${spaceId}
      and ${standingLine.endedAt} is null)`

/** A term's live definition text, or '' when it has none. */
export const liveDefinition = (termId: SQLWrapper): SQL<string> =>
  sql<string>`coalesce((select ${standingLine.text} from ${standingLine}
    where ${standingLine.kind} = 'definition'
      and ${standingLine.termId} = ${termId}
      and ${standingLine.endedAt} is null), '')`

/**
 * When a term's live definition was written, as an ISO instant (the string
 * `lineHistory`'s live row starts from), or null when it has none.
 */
export const liveDefinitionSince = (termId: SQLWrapper): SQL<string | null> =>
  sql<
    string | null
  >`(select to_char(${standingLine.createdAt} at time zone 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from ${standingLine}
    where ${standingLine.kind} = 'definition'
      and ${standingLine.termId} = ${termId}
      and ${standingLine.endedAt} is null)`

/**
 * The ordered path reads: every live line of a kind a record's spaces hold.
 * The caller hands its `db` so this module stays a set of query shapes; it
 * orders the rows by their nearness to the record.
 */

type Db = Pick<typeof Database, 'select'>

/** The live criteria line of each of these spaces, by space then id. */
export const liveCriteriaOn = (db: Db, spaceIds: ReadonlyArray<string>) =>
  db
    .select({
      id: standingLine.id,
      spaceId: standingLine.spaceId,
      text: standingLine.text,
      createdAt: standingLine.createdAt,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'criteria'),
        inArray(standingLine.spaceId, [...spaceIds]),
        isNull(standingLine.endedAt),
      ),
    )
    .orderBy(asc(standingLine.spaceId), asc(standingLine.id))

/**
 * The live guidance a context may read: the lines on these spaces and the
 * fund's, and with an `ownerId` that person's own lines too. Null reads no
 * person's line at all. Another member's personal line is never selected.
 * By creation, then id.
 */
export const liveGuidanceFor = (
  db: Db,
  ownerId: string | null,
  spaceIds: ReadonlyArray<string>,
) =>
  db
    .select({
      id: standingLine.id,
      spaceId: standingLine.spaceId,
      userId: standingLine.userId,
      text: standingLine.text,
      createdAt: standingLine.createdAt,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'guidance'),
        isNull(standingLine.endedAt),
        or(
          ownerId === null ? undefined : eq(standingLine.userId, ownerId),
          and(
            isNull(standingLine.userId),
            spaceIds.length === 0
              ? isNull(standingLine.spaceId)
              : or(
                  isNull(standingLine.spaceId),
                  inArray(standingLine.spaceId, [...spaceIds]),
                ),
          ),
        ),
      ),
    )
    .orderBy(asc(standingLine.createdAt), asc(standingLine.id))

/**
 * What the workspace export writes: every live criteria line and every live
 * fund or space memory line. No person's own line is selected, and none on a
 * space that is archived or sits under an archived one. By creation, then id.
 */
export const liveLinesForExport = (db: Db) =>
  db
    .select({
      kind: standingLine.kind,
      spaceId: standingLine.spaceId,
      text: standingLine.text,
    })
    .from(standingLine)
    .where(
      and(
        inArray(standingLine.kind, ['criteria', 'guidance']),
        isNull(standingLine.endedAt),
        isNull(standingLine.userId),
        or(
          isNull(standingLine.spaceId),
          sql`not exists (
            select 1 from space s
            join space arch on arch.path @> s.path
            where s.entity_id = ${standingLine.spaceId}
              and arch.archived_at is not null
          )`,
        ),
      ),
    )
    .orderBy(asc(standingLine.createdAt), asc(standingLine.id))

/**
 * Whose each of these lines is (null for the fund's, a space's, a
 * criteria or a definition), ended ones too: what the context's output
 * check re-reads rather than trusting the fetch.
 */
export const lineOwners = (db: Db, ids: ReadonlyArray<string>) =>
  db
    .select({ id: standingLine.id, userId: standingLine.userId })
    .from(standingLine)
    .where(inArray(standingLine.id, [...ids]))
    .orderBy(asc(standingLine.id))

/**
 * These lines, ended ones too, with the path of the space and the name of
 * the term each sits on: what a citation and its preview read. The caller
 * decides whose personal line it may show.
 */
export const linesById = (db: Db, ids: ReadonlyArray<string>) =>
  db
    .select({
      id: standingLine.id,
      kind: standingLine.kind,
      text: standingLine.text,
      spaceId: standingLine.spaceId,
      termId: standingLine.termId,
      userId: standingLine.userId,
      createdAt: standingLine.createdAt,
      path: space.path,
      term: term.name,
    })
    .from(standingLine)
    .leftJoin(space, eq(space.entityId, standingLine.spaceId))
    .leftJoin(term, eq(term.entityId, standingLine.termId))
    .where(inArray(standingLine.id, [...ids]))
    .orderBy(asc(standingLine.id))

/**
 * Every criteria line these spaces have held, ended ones too, with when each
 * began and ended, oldest first within a space: whether a rejection still
 * stands, and what a re-check was asked against, read it.
 */
export const criteriaHistoryOn = (db: Db, spaceIds: ReadonlyArray<string>) =>
  db
    .select({
      id: standingLine.id,
      spaceId: standingLine.spaceId,
      createdAt: standingLine.createdAt,
      endedAt: standingLine.endedAt,
    })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'criteria'),
        inArray(standingLine.spaceId, [...spaceIds]),
      ),
    )
    .orderBy(asc(standingLine.spaceId), asc(standingLine.createdAt))

/** Whose history: a space's criteria, or a term's definition. */
export type HistorySubject = { spaceId: string } | { termId: string }

/**
 * Every line a space's criteria or a term's definition has held, ended ones
 * too, newest first, with its author's name (null for a line no person
 * wrote, as the migration's are) and the name of whoever ended it (null while
 * live). Rides the `(address, created_at)` index.
 */
export const lineHistory = (db: Db, subject: HistorySubject) => {
  const ender = alias(user, 'ender')
  return db
    .select({
      id: standingLine.id,
      text: standingLine.text,
      author: user.name,
      endedBy: ender.name,
      createdAt: standingLine.createdAt,
      endedAt: standingLine.endedAt,
    })
    .from(standingLine)
    .leftJoin(user, eq(user.id, standingLine.createdBy))
    .leftJoin(ender, eq(ender.id, standingLine.endedBy))
    .where(
      'spaceId' in subject
        ? and(
            eq(standingLine.kind, 'criteria'),
            eq(standingLine.spaceId, subject.spaceId),
          )
        : and(
            eq(standingLine.kind, 'definition'),
            eq(standingLine.termId, subject.termId),
          ),
    )
    .orderBy(desc(standingLine.createdAt), desc(standingLine.id))
}

/** What the memory writer reads of a guidance line. */
const memoryColumns = {
  id: standingLine.id,
  text: standingLine.text,
  spaceId: standingLine.spaceId,
  userId: standingLine.userId,
  createdBy: standingLine.createdBy,
  createdAt: standingLine.createdAt,
  suggestionId: standingLine.suggestionId,
  supersedesId: standingLine.supersedesId,
  endedAt: standingLine.endedAt,
}

/**
 * One guidance line by id, ended or live. The writer appends
 * `.for('update')` inside its transaction; the caller decides whose
 * personal line it may touch.
 */
export const memoryLineById = (db: Db, id: string) =>
  db
    .select(memoryColumns)
    .from(standingLine)
    .where(and(eq(standingLine.id, id), eq(standingLine.kind, 'guidance')))

/**
 * The live guidance line at one place that says this sentence, ignoring case
 * and surrounding space: what makes remembering it twice write one line.
 * A place is the fund (both null), a space, or a person.
 */
export const liveMemoryMatching = (
  db: Db,
  place: { spaceId: string | null; userId: string | null },
  sentence: string,
) =>
  db
    .select(memoryColumns)
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, 'guidance'),
        isNull(standingLine.endedAt),
        place.spaceId === null
          ? isNull(standingLine.spaceId)
          : eq(standingLine.spaceId, place.spaceId),
        place.userId === null
          ? isNull(standingLine.userId)
          : eq(standingLine.userId, place.userId),
        sql`lower(btrim(${standingLine.text})) = lower(btrim(${sentence}))`,
      ),
    )
    .orderBy(asc(standingLine.createdAt), asc(standingLine.id))
    .limit(1)

/**
 * The live line at one address, locked for the writer's supersede: run it
 * inside the write transaction.
 */
export const liveLineForUpdate = (
  db: Db,
  a:
    | { kind: 'criteria'; spaceId: string }
    | { kind: 'definition'; termId: string },
) =>
  db
    .select({ id: standingLine.id, text: standingLine.text })
    .from(standingLine)
    .where(
      and(
        eq(standingLine.kind, a.kind),
        a.kind === 'criteria'
          ? eq(standingLine.spaceId, a.spaceId)
          : eq(standingLine.termId, a.termId),
        isNull(standingLine.endedAt),
      ),
    )
    .for('update')
