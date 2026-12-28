import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { matchesConditions } from '@spaces/core/views/filter'
import type { Condition, ConditionOp } from '@spaces/core/views/filter'
import type { RecordSort } from './paging'

/**
 * The list page against a plain in-memory reference: random rows, random
 * conditions, a random sort and a random page size, walked to the last page.
 * - The pages together are exactly the reference's rows, in its order: no row
 *   twice, none skipped, whatever the ties and the absent keys.
 * - `total` is the reference's count on every page.
 * Seeded, so a failure names the case and every run walks the same ones.
 */

type Cell = string | number | boolean | null | Array<string> | undefined

const ATTRS = [
  {
    slug: 'label',
    name: 'Label',
    type: 'text',
    cells: ['a', 'B', 'ab', 'a b', '', ' a', '10', '9', 'Z', 'é', null],
    probes: ['a', 'A', 'b', '', '1', null],
  },
  {
    slug: 'score',
    name: 'Score',
    type: 'number',
    cells: [0, -1, 1.5, 10, 9, 9, '10', '9.0', '', 'abc', true, null],
    probes: [9, '10', 0, 'abc', null, -1],
  },
  {
    slug: 'founded',
    name: 'Founded',
    type: 'date',
    cells: ['2026-01-02', '2025-12-31', '2026-01-02', '', null],
    probes: ['2026-01-02', '2026-01-01', '', null],
  },
  {
    slug: 'active',
    name: 'Active',
    type: 'checkbox',
    cells: [true, false, null],
    probes: [true, false, null],
  },
] as const satisfies ReadonlyArray<{
  slug: string
  name: string
  type: 'text' | 'number' | 'date' | 'checkbox'
  cells: ReadonlyArray<Cell>
  probes: ReadonlyArray<Condition['value']>
}>

const OPS: Array<ConditionOp> = [
  'is',
  'is_not',
  'contains',
  'empty',
  'not_empty',
  'gt',
  'lt',
]
const typeOf = (slug: string) => ATTRS.find((a) => a.slug === slug)?.type

/** mulberry32: a seeded stream, so the cases are the same on every run. */
function stream(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, pick: <T>(xs: ReadonlyArray<T>): T => xs[int(xs.length)] }
}

type Row = {
  id: string
  name: string
  createdAt: Date
  values: Record<string, Exclude<Cell, undefined>>
}

/** The sort key as the list documents it: `String(v)`, or null when absent. */
const textKey = (v: Cell): string | null =>
  v === undefined
    ? null
    : Array.isArray(v)
      ? v.join(',')
      : v === null
        ? 'null'
        : String(v)

const NUMERIC = /^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/

/** `Number(v)`, with "not a number" and "absent" both null. */
function numberKey(v: Cell): number | null {
  if (v === undefined) return null
  if (v === null) return 0
  if (typeof v === 'boolean') return v ? 1 : 0
  const s = (textKey(v) ?? '').trim()
  if (s === '') return 0
  return NUMERIC.test(s) ? Number(s) : null
}

/** Byte order, which is how Postgres orders one uuid against another. */
const byBytes = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))

/**
 * Where the database puts each text a sort can meet. The reference asks the
 * database, since the order of `x1`, `X1` and `x_2` depends on the collation
 * the test database was made with.
 */
let textRank = new Map<string, number>()
const byText = (a: string, b: string) =>
  (textRank.get(a) ?? -1) - (textRank.get(b) ?? -1)

function keyOf(row: Row, sort: RecordSort): string | number | null {
  if (sort.id === 'name') return row.name
  if (sort.id === 'createdAt') return row.createdAt.getTime()
  const slug = sort.id.slice('attr:'.length)
  return typeOf(slug) === 'number'
    ? numberKey(row.values[slug])
    : textKey(row.values[slug])
}

/** Nulls last in both directions, then the id in the sort's direction. */
function referenceOrder(rows: Array<Row>, sort: RecordSort): Array<Row> {
  const dir = sort.desc ? -1 : 1
  return [...rows].sort((x, y) => {
    const a = keyOf(x, sort)
    const b = keyOf(y, sort)
    if (a === null && b !== null) return 1
    if (a !== null && b === null) return -1
    if (a !== null && b !== null) {
      const c =
        typeof a === 'number' && typeof b === 'number'
          ? a - b
          : byText(String(a), String(b))
      if (c !== 0) return dir * c
    }
    return dir * byBytes(x.id, y.id)
  })
}

const SORTS: ReadonlyArray<string> = [
  'name',
  'createdAt',
  ...ATTRS.map((a) => `attr:${a.slug}`),
]
const LIMITS = [1, 2, 3, 7, 50]
const SEARCHES = ['', '', '', 'x', 'X1', '_', '%', 'x_']

let objectId = ''
let rows: Array<Row> = []

beforeAll(async () => {
  const { Effect } = await import('effect')
  const { createObjectProgram } =
    await import('@spaces/core/writes/attributes/object-registry')
  const { createAttributeProgram } =
    await import('@spaces/core/writes/attributes/create')
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')

  const tag = randomUUID().slice(0, 8)
  const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!actor) throw new Error('the seed has no user')
  const object = await Effect.runPromise(
    createObjectProgram({
      singular: `Ledger ${tag}`,
      plural: `Ledgers ${tag}`,
      createdBy: actor.id,
    }),
  )
  objectId = object.id
  for (const a of ATTRS)
    await Effect.runPromise(
      createAttributeProgram({
        objectId,
        name: a.name,
        type: a.type,
        createdBy: actor.id,
      }),
    )

  const rnd = stream(7)
  const names = ['x1', 'x1', 'X1', 'x_2', 'y%', 'y', 'xy', 'zx_']
  const days = [1, 1, 2, 3]
  const drawn = Array.from({ length: 48 }, () => {
    const values: Row['values'] = {}
    for (const a of ATTRS) {
      // One draw in four leaves the key out altogether.
      if (rnd.int(4) === 0) continue
      values[a.slug] = rnd.pick<Exclude<Cell, undefined>>(a.cells)
    }
    return {
      name: rnd.pick(names),
      createdAt: new Date(Date.UTC(2026, 0, rnd.pick(days))),
      values,
    }
  })
  const inserted = await db
    .insert(entity)
    .values(
      drawn.map((r) => ({
        kind: 'custom' as const,
        objectId,
        canonicalName: r.name,
        createdAt: r.createdAt,
        values: r.values,
      })),
    )
    .returning({ id: entity.id })
  rows = drawn.map((r, i) => ({ ...r, id: inserted[i].id }))

  const { sql } = await import('drizzle-orm')
  const texts = new Set<string>()
  for (const r of rows) {
    texts.add(r.name)
    for (const v of Object.values(r.values)) {
      const key = textKey(v)
      if (key !== null) texts.add(key)
    }
  }
  const ranked = await db.execute<{ t: string }>(
    sql`select t from (values ${sql.join(
      [...texts].map((t) => sql`(${t}::text)`),
      sql`, `,
    )}) as v(t) order by t`,
  )
  textRank = new Map(ranked.rows.map((r, i) => [r.t, i]))
})

describe('the list page agrees with an in-memory reference', () => {
  it('pages every random filter and sort without repeating or skipping a row', async () => {
    const { Effect } = await import('effect')
    const { listRecordsProgram } = await import('./records')
    const rnd = stream(2026)

    for (let n = 0; n < 160; n++) {
      const conditions: Array<Condition> = Array.from(
        { length: rnd.int(3) },
        () => {
          const a = rnd.pick(ATTRS)
          return {
            slug: a.slug,
            op: rnd.pick(OPS),
            value: rnd.pick<Condition['value']>(a.probes),
          }
        },
      )
      const sort: RecordSort = { id: rnd.pick(SORTS), desc: rnd.int(2) === 0 }
      const limit = rnd.pick(LIMITS)
      const q = rnd.pick(SEARCHES)
      const label = JSON.stringify({ n, conditions, sort, limit, q })

      const expected = referenceOrder(
        rows.filter(
          (r) =>
            matchesConditions(r.values, conditions, typeOf) &&
            r.name.toLowerCase().includes(q.toLowerCase()),
        ),
        sort,
      ).map((r) => r.id)

      const seen: Array<string> = []
      let cursor: string | null = null
      for (let page = 0; page <= rows.length; page++) {
        const got: {
          total: number
          rows: Array<{ id: string }>
          nextCursor: string | null
        } = await Effect.runPromise(
          listRecordsProgram(objectId, conditions, { sort, limit, q, cursor }),
        )
        expect(got.total, label).toBe(expected.length)
        expect(got.rows.length, label).toBeLessThanOrEqual(limit)
        seen.push(...got.rows.map((r) => r.id))
        cursor = got.nextCursor
        if (cursor === null) break
      }
      expect(cursor, label).toBeNull()
      expect(seen, label).toEqual(expected)
    }
  }, 120_000)
})
