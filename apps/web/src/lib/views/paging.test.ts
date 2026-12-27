import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { decodeCursor, encodeCursor, readCursor } from './paging'
import type { RecordSort, SortPlan } from './paging'

/**
 * A cursor is the reader's input, so one that decodes yet does not fit the
 * query — a made-up id, or a key cut under a sort that has since changed
 * type — must land on page one, never reach Postgres as a cast that throws.
 */

const planOf = (cast: SortPlan['cast']): SortPlan => ({
  expr: sql`1`,
  cast,
  desc: false,
})

const ID = '7f1c2a9e-3b4d-4e5f-8a6b-0c1d2e3f4a5b'

describe('decodeCursor and readCursor — what a cursor must look like', () => {
  it('refuses an id that is not a uuid', () => {
    const text = planOf('text')
    expect(readCursor(encodeCursor({ k: null, id: 'nope' }), text)).toBeNull()
    expect(readCursor(encodeCursor({ k: 'x', id: `${ID}x` }), text)).toBeNull()
    expect(readCursor(encodeCursor({ k: 'x', id: ID }), text)).toEqual({
      k: 'x',
      id: ID,
    })
  })

  it('leaves the decoder open to a list that pages on ids of another shape', () => {
    expect(decodeCursor(encodeCursor({ k: 'x', id: 't:thread-1' }))).toEqual({
      k: 'x',
      id: 't:thread-1',
    })
  })

  it('accepts every key shape Postgres prints for the cast, and a null key for any', () => {
    const fits: Array<[SortPlan['cast'], string | null]> = [
      ['text', ''],
      ['text', "1'; drop table entity; --"],
      ['numeric', '0'],
      ['numeric', '-12'],
      ['numeric', '3.1400'],
      ['numeric', '123456789012345678901234567890.5'],
      ['timestamptz', '2026-12-27 10:00:00+00'],
      ['timestamptz', '2026-12-27 10:00:00.123456+00'],
      ['timestamptz', '2024-02-29 23:59:59.5+05:30'],
      ['timestamptz', '1883-11-18 12:00:00-04:56:02'],
      ['text', null],
      ['numeric', null],
      ['timestamptz', null],
    ]
    for (const [cast, k] of fits)
      expect(readCursor(encodeCursor({ k, id: ID }), planOf(cast))).toEqual({
        k,
        id: ID,
      })
  })

  it('refuses a key the cast would throw on', () => {
    const misfits: Array<[SortPlan['cast'], string]> = [
      ['numeric', ''],
      ['numeric', 'abc'],
      ['numeric', '1e5'],
      ['numeric', 'NaN'],
      ['numeric', 'Infinity'],
      ['numeric', '1.'],
      ['numeric', '9'.repeat(131073)],
      ['text', 'a\u0000b'],
      ['numeric', '2026-12-27 10:00:00+00'],
      ['timestamptz', 'Acme'],
      ['timestamptz', '2026-01-01'],
      ['timestamptz', '2026-02-30 00:00:00+00'],
      ['timestamptz', '2025-02-29 00:00:00+00'],
      ['timestamptz', '2026-13-01 00:00:00+00'],
      ['timestamptz', '2026-01-01 25:00:00+00'],
      ['timestamptz', '2026-01-01 10:60:00+00'],
      ['timestamptz', '2026-01-01 10:00:00+16'],
      ['timestamptz', '0000-01-01 10:00:00+00'],
      ['timestamptz', 'infinity'],
    ]
    for (const [cast, k] of misfits)
      expect(readCursor(encodeCursor({ k, id: ID }), planOf(cast))).toBeNull()
  })

  it('treats a missing or unreadable cursor as page one', () => {
    expect(readCursor(undefined, planOf('text'))).toBeNull()
    expect(readCursor(null, planOf('text'))).toBeNull()
    expect(readCursor('%%%', planOf('text'))).toBeNull()
  })
})

/**
 * A custom object with a number attribute and rows whose `created_at` is the
 * database's own `now()`, so the timestamptz keys carry microseconds. The
 * rows go in over several statements so some keys differ and some tie.
 */
async function fixture() {
  const { Effect } = await import('effect')
  const { createObjectProgram } =
    await import('@spaces/core/writes/attributes/object-registry')
  const { createAttributeProgram } =
    await import('@spaces/core/writes/attributes/create')
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')

  const tag = randomUUID().slice(0, 8)
  const [actor] = await db.select({ id: user.id }).from(user).limit(1)
  const object = await Effect.runPromise(
    createObjectProgram({
      singular: `Vault ${tag}`,
      plural: `Vaults ${tag}`,
      createdBy: actor.id,
    }),
  )
  await Effect.runPromise(
    createAttributeProgram({
      objectId: object.id,
      name: 'Weight',
      type: 'number',
      createdBy: actor.id,
    }),
  )
  // Negative, fractional, tied and missing weights; a missing one is a null key.
  const weights = [-2.5, 0, 0, 7, 1000.125, null, 3, null, -2.5]
  const row = (w: number | null, i: number) => ({
    kind: 'custom' as const,
    objectId: object.id,
    canonicalName: `Vault ${tag} ${String(i).padStart(2, '0')}`,
    values: w === null ? {} : { weight: w },
  })
  await db.insert(entity).values(row(weights[0], 0))
  await db
    .insert(entity)
    .values(weights.slice(1, 5).map((w, i) => row(w, i + 1)))
  for (const [i, w] of weights.slice(5).entries())
    await db.insert(entity).values(row(w, i + 5))
  return { objectId: object.id, count: weights.length }
}

const SORTS: Array<RecordSort> = [
  { id: 'name', desc: false },
  { id: 'attr:weight', desc: false },
  { id: 'attr:weight', desc: true },
  { id: 'createdAt', desc: true },
  { id: 'createdAt', desc: false },
]

describe('listRecordsProgram — every cursor fits, no cursor throws', () => {
  it('hands out only cursors readCursor accepts, and the walk visits each row once', async () => {
    const { Effect } = await import('effect')
    const { listRecordsProgram } = await import('./records')
    const { lensRegistry } = await import('./inverse')
    const { entityValuesResolver } = await import('./resolve')
    const { planSort } = await import('./paging')
    const { objectId, count } = await fixture()
    const resolve = entityValuesResolver((await lensRegistry(objectId)).live)

    for (const sort of SORTS) {
      const plan = planSort(sort, resolve)
      const seen: Array<string> = []
      let cursor: string | null = null
      for (let step = 0; step <= count; step++) {
        const page: { rows: Array<{ id: string }>; nextCursor: string | null } =
          await Effect.runPromise(
            listRecordsProgram(objectId, [], { sort, limit: 1, cursor }),
          )
        seen.push(...page.rows.map((r) => r.id))
        cursor = page.nextCursor
        if (cursor === null) break
        expect(readCursor(cursor, plan), `${sort.id} ${cursor}`).not.toBeNull()
      }
      expect(cursor).toBeNull()
      expect(seen).toHaveLength(count)
      expect(new Set(seen).size).toBe(count)
    }
  })

  it('serves page one for a made-up id or a key from another sort', async () => {
    const { Effect } = await import('effect')
    const { listRecordsProgram } = await import('./records')
    const { objectId } = await fixture()
    const stale = [
      encodeCursor({ k: null, id: 'nope' }),
      encodeCursor({ k: 'Acme', id: ID }),
    ]
    for (const cursor of stale) {
      for (const sort of [null, { id: 'attr:weight', desc: false }]) {
        const expected = await Effect.runPromise(
          listRecordsProgram(objectId, [], { limit: 3, sort }),
        )
        const exit = await Effect.runPromiseExit(
          listRecordsProgram(objectId, [], { limit: 3, sort, cursor }),
        )
        expect(exit._tag).toBe('Success')
        if (exit._tag === 'Success')
          expect(exit.value.rows.map((r) => r.id)).toEqual(
            expected.rows.map((r) => r.id),
          )
      }
    }
  })

  it('never fails on a hostile key, under any of the three casts', async () => {
    const { Effect } = await import('effect')
    const { listRecordsProgram } = await import('./records')
    const { objectId } = await fixture()
    const hostile = [
      '',
      'abc',
      '1e5',
      'NaN',
      'Infinity',
      '2026-02-30 00:00:00+00',
      '2026-13-01 00:00:00+00',
      '2026-01-01 25:00:00+00',
      '2026-01-01',
      "1'; drop table entity; --",
      'x'.repeat(300),
      'a\u0000b',
      '9'.repeat(131073),
    ]
    const sorts: Array<RecordSort> = [
      { id: 'name', desc: false },
      { id: 'attr:weight', desc: false },
      { id: 'createdAt', desc: true },
    ]
    const failures: Array<string> = []
    for (const k of hostile)
      for (const sort of sorts) {
        const exit = await Effect.runPromiseExit(
          listRecordsProgram(objectId, [], {
            sort,
            limit: 2,
            cursor: encodeCursor({ k, id: ID }),
          }),
        )
        if (exit._tag === 'Failure') failures.push(`${sort.id} ${k}`)
      }
    expect(failures).toEqual([])
  })
})

describe('listCompaniesPageProgram — a stale cursor is page one', () => {
  it('serves page one for a made-up id and for a key the default sort cannot cast', async () => {
    const { Effect } = await import('effect')
    const { listCompaniesPageProgram } = await import('./directory')
    const { db } = await import('@spaces/db')
    const { company, entity } = await import('@spaces/db/schema')

    const tag = randomUUID().slice(0, 8)
    const rows = await db
      .insert(entity)
      .values(
        Array.from({ length: 4 }, (_, i) => ({
          kind: 'company' as const,
          canonicalName: `Brindle ${tag} ${i}`,
        })),
      )
      .returning({ id: entity.id })
    await db.insert(company).values(rows.map((r) => ({ entityId: r.id })))

    const expected = await Effect.runPromise(
      listCompaniesPageProgram([], { q: tag, limit: 2 }),
    )
    for (const cursor of [
      encodeCursor({ k: null, id: 'nope' }),
      encodeCursor({ k: 'Acme', id: ID }),
    ]) {
      const exit = await Effect.runPromiseExit(
        listCompaniesPageProgram([], { q: tag, limit: 2, cursor }),
      )
      expect(exit._tag).toBe('Success')
      if (exit._tag === 'Success')
        expect(exit.value.rows.map((r) => r.id)).toEqual(
          expected.rows.map((r) => r.id),
        )
    }
  })
})
