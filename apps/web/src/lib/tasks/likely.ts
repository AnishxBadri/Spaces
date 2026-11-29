import { Effect } from 'effect'
import { and, desc, eq, inArray, isNull, max } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, objectDef } from '@spaces/db/schema'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { TaskEditFailed } from './edit'
import { TASK_RECORD_KINDS } from './kinds'

/** How many records the task window's `About` sheet offers before a word is typed. */
const LIKELY_RECORDS = 6

/**
 * The records tasks were most recently made about: what the `About` sheet
 * lists before anything is typed, after the page's own record. A fund works
 * a few names at a time, so the last ones linked are the likely next ones.
 */
export const likelyTaskRecordsProgram = Effect.fn('likelyTaskRecordsProgram')(
  function* () {
    return yield* Effect.tryPromise({
      try: () =>
        db
          .select({
            id: entity.id,
            name: entity.canonicalName,
            kind: entity.kind,
            objectSlug: objectDef.slug,
          })
          .from(taskEntity)
          .innerJoin(task, eq(task.id, taskEntity.taskId))
          .innerJoin(entity, eq(entity.id, taskEntity.entityId))
          .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
          // A merged or archived record leaves every picker.
          .where(
            and(
              isNull(entity.mergedIntoId),
              isNull(entity.archivedAt),
              inArray(entity.kind, TASK_RECORD_KINDS),
            ),
          )
          .groupBy(entity.id, objectDef.slug)
          .orderBy(desc(max(task.createdAt)))
          .limit(LIKELY_RECORDS),
      catch: (cause) => new TaskEditFailed({ cause }),
    })
  },
)
