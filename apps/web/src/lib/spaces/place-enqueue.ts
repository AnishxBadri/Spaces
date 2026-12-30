import { Effect } from 'effect'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { QUEUES } from '@spaces/core/queue/names'
import type { PlaceAfter } from '@spaces/core/writes/attributes/values'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import { enqueue } from '#/lib/queue'

/**
 * The filing chain's triggers: one `entity.place` per company, keyed on it,
 * sent after the write that changed what the company is read from has
 * committed. A chain runs as a member, so each trigger names one:
 * - a document filed on the company finished extraction: who uploaded it,
 *   else its author, else whoever bound its folder, else the company's
 *   creator; with none of them, nothing is sent;
 * - a note filed on the company saved: whoever saved it;
 * - its description changed: whoever changed it (`SetValuesResult.placeAfter`);
 * - the company created by hand: whoever created it.
 * A private document or note sends nothing: it is never read. Nothing is
 * sent while no model is routed to `classify`, and no trigger ever fails
 * the write that sent it.
 */

const quietly = <TValue>(fallback: TValue, run: () => Promise<TValue>) =>
  Effect.tryPromise(run).pipe(
    Effect.catch((failure) =>
      Effect.logWarning('placement trigger: read failed', failure).pipe(
        Effect.as(fallback),
      ),
    ),
  )

/** Whether any route serves `classify`: the cheap answer on a keyless box. */
const classifyRouted = Effect.fn('place.classifyRouted')(function* () {
  const routed = yield* isLaneRoutedProgram('classify', null)
  return routed.normal || routed.sensitive
})

/** One `entity.place` for each company, as its member; answers how many were sent. */
export const enqueuePlacementsProgram = Effect.fn('enqueuePlacements')(
  function* (owed: ReadonlyArray<PlaceAfter>) {
    if (owed.length === 0 || !(yield* classifyRouted())) return 0
    let sent = 0
    const seen = new Set<string>()
    for (const o of owed) {
      if (seen.has(o.companyId)) continue
      seen.add(o.companyId)
      const id = yield* Effect.promise(() =>
        enqueue(
          QUEUES.placeEntity,
          { entityId: o.companyId, userId: o.memberId },
          { singletonKey: o.companyId },
        ),
      )
      if (id !== null) sent += 1
    }
    return sent
  },
)

/** The live companies a source is filed on (`tagged_in`). */
const companiesFiledOn = (sourceId: string) =>
  quietly([], async () => {
    const rows = await db.execute<{
      id: string
      created_by: string | null
    }>(sql`
      select e.id, e.created_by
      from link l
      join entity e on e.id = l.to_entity_id
      where l.from_entity_id = ${sourceId}::uuid
        and l.relation = 'tagged_in'
        and e.kind = 'company'
        and e.merged_into_id is null
      order by e.id
    `)
    return rows.rows
  })

/** A document finished extraction: each company it is filed on. */
export const placeAfterDocumentProgram = Effect.fn('placeAfterDocument')(
  function* (documentId: string) {
    const doc = (yield* quietly([], async () => {
      const rows = await db.execute<{
        visibility: string
        member: string | null
      }>(sql`
        select d.visibility::text as visibility,
               coalesce(d.uploaded_by, d.author_id, b.bound_by) as member
        from document d
        left join storage_binding b on b.id = d.binding_id
        where d.entity_id = ${documentId}::uuid
      `)
      return rows.rows
    })).at(0)
    if (doc === undefined || doc.visibility === 'private') return 0
    const owed = (yield* companiesFiledOn(documentId)).flatMap((c) => {
      const memberId = doc.member ?? c.created_by
      return memberId === null ? [] : [{ companyId: c.id, memberId }]
    })
    return yield* enqueuePlacementsProgram(owed)
  },
)

/** A shared note was saved by `memberId`: each company it is filed on. */
export const placeAfterNoteProgram = Effect.fn('placeAfterNote')(function* (
  noteId: string,
  memberId: string,
) {
  const owed = (yield* companiesFiledOn(noteId)).map((c) => ({
    companyId: c.id,
    memberId,
  }))
  return yield* enqueuePlacementsProgram(owed)
})
