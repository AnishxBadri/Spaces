import { Effect } from 'effect'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { serverQuery } from '#/lib/server/query'

/**
 * The companies that fit nowhere: read by the filing chain, matched to no
 * space (`placement_check.outcome = no_match`), and filed in none, by the
 * app or a person. A company with nothing to read (`no_material`) is
 * unfiled, and is not here. Merged and archived companies are left out.
 */

export type FitsNowhereCompany = {
  id: string
  name: string
  /** When the filing chain last found it fits no space, ISO. */
  checkedAt: string
}

export type FitsNowhere = {
  count: number
  /** Latest check first; a tie falls to the id. */
  companies: Array<FitsNowhereCompany>
}

export const fitsNowhereProgram = Effect.fn('fitsNowhere')(function* () {
  const rows = yield* serverQuery(
    () =>
      db.execute<{ id: string; name: string; checked_at: string }>(sql`
        select e.id, e.canonical_name as name,
               to_char(pc.checked_at at time zone 'UTC',
                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as checked_at
        from placement_check pc
        join entity e on e.id = pc.entity_id
        where pc.outcome = 'no_match'
          and e.kind = 'company'
          and e.merged_into_id is null
          and e.archived_at is null
          and not exists (
            select 1 from entity_space es where es.entity_id = e.id
          )
        order by pc.checked_at desc, e.id
      `),
    'spaces',
  )
  const companies = rows.rows.map((r) => ({
    id: r.id,
    name: r.name,
    checkedAt: r.checked_at,
  }))
  const out: FitsNowhere = { count: companies.length, companies }
  return out
})

/** The line `list_spaces` ends with, or null when every company fits. */
export const fitsNowhereLine = (count: number): string | null =>
  count === 0
    ? null
    : `${String(count)} ${count === 1 ? 'company fits' : 'companies fit'} no space`
