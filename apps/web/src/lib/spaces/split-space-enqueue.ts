import { Effect } from 'effect'
import { sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { QUEUES } from '@spaces/core/queue/names'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import { enqueue } from '#/lib/queue'
import { SPLIT_SPACE_MIN } from '@spaces/core/ai/space-split'

/**
 * Send `space.split` as `memberId` for each of `spaceIds` that holds
 * `SPLIT_SPACE_MIN` or more live companies directly as `does`, after a
 * placement run filed a company there. Keyed by the space, so a burst of
 * placements in one space is one queued job. Nothing is sent while no
 * model is routed to the writing lane, and a read or send that fails sends
 * nothing rather than failing the run. Answers the spaces a job was sent for.
 */
export const enqueueSplitSpacesProgram = Effect.fn('enqueueSplitSpaces')(
  function* (memberId: string, spaceIds: ReadonlyArray<string>) {
    const unique = [...new Set(spaceIds)]
    if (unique.length === 0) return []
    const routed = yield* isLaneRoutedProgram('synthesize', null)
    if (!routed.normal) return []
    const crowded = yield* Effect.tryPromise(async () => {
      const rows = await db.execute<{ id: string }>(sql`
        select es.space_id as id
        from entity_space es
        join entity e on e.id = es.entity_id
        where es.space_id in (${sql.join(
          unique.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
          and es.strength = 'does'
          and e.kind = 'company'
          and e.merged_into_id is null
          and e.archived_at is null
        group by es.space_id
        having count(*) >= ${SPLIT_SPACE_MIN}
      `)
      return rows.rows.map((r) => r.id).sort()
    }).pipe(
      Effect.catch((failure) =>
        Effect.logWarning('space.split: count failed', failure).pipe(
          Effect.as([]),
        ),
      ),
    )
    const sent: Array<string> = []
    for (const spaceId of crowded) {
      const id = yield* Effect.tryPromise(() =>
        enqueue(
          QUEUES.splitSpace,
          { userId: memberId, spaceId },
          { singletonKey: spaceId },
        ),
      ).pipe(
        Effect.catch((failure) =>
          Effect.logWarning('space.split: send failed', failure).pipe(
            Effect.as(null),
          ),
        ),
      )
      if (id !== null) sent.push(spaceId)
    }
    return sent
  },
)
