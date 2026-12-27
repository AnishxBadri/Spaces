import { sql } from 'drizzle-orm'
import { entity } from '@spaces/db/schema'
import { compileSortKey } from './sql'
import { interactionStatAt } from './resolve'
import { interactionStatField } from './stat-fields'
import { inverseCountOf } from './inverse-fields'
import { RECORD_PAGE_MAX, RECORD_PAGE_SIZE } from './page-size'
import type { SQL } from 'drizzle-orm'
import type { FieldResolver, SortCast } from './sql'

/**
 * The one keyset pager for every entity-backed list surface.
 * - One cursor shape, page size and foot: a second spelling of "strictly
 *   after this row" would one day disagree about nulls.
 * - Assumes paging over `entity`: sort key is a column or a `values` member,
 *   tiebreaker `entity.id`. The `where`, joins and side queries stay with the surface.
 * - Keyset, not offset: a record born mid-paging would shift offsets, showing
 *   a row twice or never.
 */

/**
 * A sort as the table spells it: the column id, which is `name`,
 * `createdAt`, or `attr:<slug>`. The grid is the only caller and those ids
 * are its own, so the translation to a column or a `values` member lives
 * here rather than being re-derived on the client and sent as SQL-ish input.
 */
export type RecordSort = { id: string; desc: boolean }

/** What every paged list surface takes beyond its own conditions. */
export type ListPageOptions = {
  /** Opaque keyset cursor from a previous page's `nextCursor`. */
  cursor?: string | null
  /** Rows per page; clamped to `RECORD_PAGE_MAX`. */
  limit?: number
  /** The view's sort, or the header the reader clicked. */
  sort?: RecordSort | null
  /** The toolbar's text box. */
  q?: string
}

/** The default order, and the fallback for a sort key this surface has not got. */
const NEWEST_FIRST: RecordSort = { id: 'createdAt', desc: true }

export type SortPlan = {
  expr: SQL
  cast: SortCast | 'timestamptz'
  desc: boolean
}

/** A page's place in the order: the last row's sort key, and its id. */
export type PageCursor = { k: string | null; id: string }

/**
 * The table's column id, compiled to an `order by` expression over `entity`.
 * `name` and `createdAt` are columns; `attr:<slug>` goes through the same
 * `resolve` seam the conditions use, so an archived attribute drops its sort
 * exactly as it drops its condition — the list stays ordered, by the default
 * key. A `stat:` id sorts on its interaction timestamp, a `count:` id on
 * an inverse attribute's count. Anything this surface has no key for (`spaces`, `domains`) falls back the same way;
 * those columns disable their sort menu rather than promising an order
 * nobody can serve.
 */
export function planSort(
  sort: RecordSort | null | undefined,
  resolve: FieldResolver,
): SortPlan {
  const s = sort ?? NEWEST_FIRST
  const created: SortPlan = {
    expr: sql`${entity.createdAt}`,
    cast: 'timestamptz',
    desc: s.desc,
  }
  if (s.id === 'name')
    return { expr: sql`${entity.canonicalName}`, cast: 'text', desc: s.desc }
  // The stat columns sort on the timestamp itself, not on its filter day.
  const stat = interactionStatField(s.id)
  if (stat)
    return { expr: interactionStatAt(stat), cast: 'timestamptz', desc: s.desc }
  // `attr:<slug>` is an attribute column, `count:<slug>` an inverse's count.
  const slug = s.id.startsWith('attr:')
    ? s.id.slice('attr:'.length)
    : inverseCountOf(s.id) === null
      ? null
      : s.id
  if (slug !== null) {
    const field = resolve(slug)
    if (!field) return { ...created, desc: NEWEST_FIRST.desc }
    const key = compileSortKey(field)
    return { expr: key.expr, cast: key.cast, desc: s.desc }
  }
  return s.id === 'createdAt'
    ? created
    : { ...created, desc: NEWEST_FIRST.desc }
}

/** The cursor's `k`, cast back to the type the order by compares. */
const keyLiteral = (k: string, cast: SortPlan['cast']): SQL =>
  cast === 'numeric'
    ? sql`${k}::numeric`
    : cast === 'timestamptz'
      ? sql`${k}::timestamptz`
      : sql`${k}::text`

/**
 * "Strictly after the cursor, in this order." Null keys sort last in both
 * directions, so a cursor whose key is null has already passed every
 * non-null row and only `id` is left to break the tie; a cursor with a key
 * has not reached the null tail yet, which is why `is null` is an
 * alternative rather than an exclusion.
 */
export function afterCursor(plan: SortPlan, cur: PageCursor): SQL {
  const cmp = plan.desc ? sql`<` : sql`>`
  if (cur.k === null)
    return sql`(${plan.expr} is null and ${entity.id} ${cmp} ${cur.id}::uuid)`
  const lit = keyLiteral(cur.k, plan.cast)
  return sql`((${plan.expr} ${cmp} ${lit})
    or (${plan.expr} = ${lit} and ${entity.id} ${cmp} ${cur.id}::uuid)
    or ${plan.expr} is null)`
}

/** The order the cursor was cut from — both halves, in both directions. */
export function orderByPage(plan: SortPlan): SQL {
  const dir = plan.desc ? sql`desc` : sql`asc`
  return sql`${plan.expr} ${dir} nulls last, ${entity.id} ${dir}`
}

/**
 * The sort key as text, selected alongside the row so the cursor can carry
 * it; `keyLiteral` casts it back on the way in.
 */
export const sortKeyColumn = (plan: SortPlan): SQL<string | null> =>
  sql<string | null>`(${plan.expr})::text`

export const encodeCursor = (c: PageCursor): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')

/**
 * What `afterCursor` casts `id` to `uuid` with; anything else would throw.
 * Checked in `readCursor`, not `decodeCursor`: other lists page on ids of
 * their own shape through the same decoder.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * `numeric::text`: never an exponent, NaN or Infinity from a json number.
 * The digit caps are `numeric`'s own, past which the cast overflows.
 */
const NUMERIC = /^-?\d{1,131072}(\.\d{1,16383})?$/

/** `timestamptz::text`, captured so the date and time can be range-checked. */
const TIMESTAMPTZ =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?[+-](\d{2})(?::(\d{2})(?::(\d{2}))?)?$/

/** Opaque in, opaque out: an unreadable cursor is page one, never an error. */
export function decodeCursor(raw: string): PageCursor | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  if (!('id' in parsed) || !('k' in parsed)) return null
  const { id, k } = parsed
  if (typeof id !== 'string' || id === '') return null
  if (k !== null && typeof k !== 'string') return null
  return { id, k }
}

/**
 * The shape check alone would pass `2026-02-30`; Postgres would throw on
 * it, so the fields must name a real moment and an offset it accepts.
 */
function isTimestamptz(k: string): boolean {
  const m = TIMESTAMPTZ.exec(k)
  if (!m) return false
  // The fraction is any digits, so it needs no range; an absent offset
  // minute or second is a match slot holding undefined, hence the defaults.
  const [y, mo, d, h, mi, s, oh, om, os] = [
    m[1],
    m[2],
    m[3],
    m[4],
    m[5],
    m[6],
    m[8],
    m[9] || '0',
    m[10] || '0',
  ].map(Number)
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return (
    y >= 1 &&
    mo >= 1 &&
    mo <= 12 &&
    d >= 1 &&
    d <= days[mo - 1] &&
    h <= 23 &&
    mi <= 59 &&
    s <= 59 &&
    oh <= 15 &&
    om <= 59 &&
    os <= 59
  )
}

const keyFits = (k: string, cast: SortPlan['cast']): boolean =>
  cast === 'numeric'
    ? NUMERIC.test(k)
    : cast === 'timestamptz'
      ? isTimestamptz(k)
      : // A NUL is the one string Postgres refuses as a text parameter.
        !k.includes('\u0000')

/**
 * The cursor this plan can page from, or null for page one. A cursor cut
 * under another sort — the attribute archived or retyped since — carries a
 * key `afterCursor` could not cast, so it starts over rather than failing.
 */
export function readCursor(
  raw: string | null | undefined,
  plan: SortPlan,
): PageCursor | null {
  if (!raw) return null
  const cur = decodeCursor(raw)
  if (cur === null || !UUID.test(cur.id)) return null
  return cur.k === null || keyFits(cur.k, plan.cast) ? cur : null
}

/** A hostile `limit` still costs one page's work, not the table. */
export const clampLimit = (limit?: number): number =>
  Math.max(1, Math.min(limit ?? RECORD_PAGE_SIZE, RECORD_PAGE_MAX))

/** `%`, `_` and `\` are LIKE syntax; a reader typing them means the characters. */
export const likeArg = (q: string) =>
  `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/**
 * The `limit + 1` convention, in one place: a surface asks Postgres for one
 * row more than the reader wanted, and the extra row's *existence* is the
 * only question — it is never returned. `nextCursor` null is what the foot
 * reads as "end".
 */
export function cutPage<T extends { id: string; sortKey: string | null }>(
  page: Array<T>,
  limit: number,
): { rows: Array<T>; nextCursor: string | null } {
  const rows = page.slice(0, limit)
  const last = rows.at(-1)
  return {
    rows,
    nextCursor:
      page.length > limit && last
        ? encodeCursor({ k: last.sortKey, id: last.id })
        : null,
  }
}
