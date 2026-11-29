import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  max,
  notInArray,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import {
  entity,
  interaction,
  interactionEntity,
  objectDef,
} from '@spaces/db/schema'
import { interactionHolders } from '#/lib/interactions/holders'
import type { LikelyRecordsInput } from './likely-input'

/** How many rows a rail picker lists before a word is typed. */
export const LIKELY_RECORDS = 8

class LikelyRecordsFailed extends Schema.TaggedError<LikelyRecordsFailed>()(
  'LikelyRecordsFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.records
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new LikelyRecordsFailed({ cause }),
  })

/** The row a search hit is, so a suggestion draws as one. */
const columns = {
  id: entity.id,
  name: entity.canonicalName,
  kind: entity.kind,
  objectSlug: objectDef.slug,
}

/**
 * The records of a target a picker offers to link before anything is typed:
 * first those that share an interaction with the record (the record's own,
 * on a deal also its company's and contacts'), latest shared interaction
 * first, then the target's most recently added. Never the record itself, one
 * already linked, or a merged or archived record, the same floor
 * `searchEntities` holds, so a suggestion never names what a search hides.
 */
export const likelyRecordsProgram = Effect.fn('likelyRecordsProgram')(
  function* (data: LikelyRecordsInput) {
    const holders = yield* interactionHolders(data.recordId).pipe(
      Effect.mapError((cause) => new LikelyRecordsFailed({ cause })),
    )
    const pickable = (besides: ReadonlyArray<string>) =>
      and(
        isNull(entity.mergedIntoId),
        isNull(entity.archivedAt),
        data.objectId !== undefined
          ? eq(entity.objectId, data.objectId)
          : data.kind !== undefined
            ? eq(entity.kind, data.kind)
            : isNotNull(entity.objectId),
        notInArray(entity.id, [data.recordId, ...data.linked, ...besides]),
      )

    const held = alias(interactionEntity, 'held')
    const shared = yield* query(() =>
      db
        .select(columns)
        .from(held)
        .innerJoin(interaction, eq(interaction.id, held.interactionId))
        .innerJoin(
          interactionEntity,
          eq(interactionEntity.interactionId, held.interactionId),
        )
        .innerJoin(entity, eq(entity.id, interactionEntity.entityId))
        .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
        .where(and(inArray(held.entityId, holders), pickable([])))
        .groupBy(entity.id, objectDef.slug)
        .orderBy(desc(max(interaction.occurredAt)), asc(entity.canonicalName))
        .limit(LIKELY_RECORDS),
    )
    const room = LIKELY_RECORDS - shared.length
    if (room === 0) return shared
    const recent = yield* query(() =>
      db
        .select(columns)
        .from(entity)
        .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
        .where(pickable(shared.map((r) => r.id)))
        .orderBy(desc(entity.createdAt), asc(entity.id))
        .limit(room),
    )
    return [...shared, ...recent]
  },
)
