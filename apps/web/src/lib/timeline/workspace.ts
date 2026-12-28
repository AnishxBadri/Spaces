import { Effect } from 'effect'
import { and, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { entity } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { jsonString } from '@spaces/core/json'
import { canReadNoteSql } from '@spaces/core/writes/read/can-read-sql'

/**
 * The workspace's latest activity as Today's Team activity reads it, for one
 * reader. A line about a note or a file the reader cannot open is not theirs
 * at all, as the subject or as what the verb acted on, and it is left out
 * before the limit so the feed still fills with lines they can read.
 * - A `document.deleted` line has no file left to ask, so the name it kept
 *   is printed only to whoever wrote the line.
 */
export const workspaceActivityProgram = Effect.fn('workspaceActivity')(
  function* (viewer: { id: string }) {
    const object = alias(entity, 'object_entity')
    const rows = yield* Effect.promise(() =>
      db
        .select({
          id: activity.id,
          verb: activity.verb,
          at: activity.at,
          actorName: user.name,
          subjectId: activity.subjectEntityId,
          subjectName: entity.canonicalName,
          subjectKind: entity.kind,
          subjectReadable: sql<boolean>`${canReadNoteSql(viewer.id, sql`${activity.subjectEntityId}`)}`,
          objectEntityName: object.canonicalName,
          objectKind: object.kind,
          objectReadable: sql<boolean>`${canReadNoteSql(viewer.id, sql`${activity.objectEntityId}`)}`,
          // A kept filename is shown beside a file that still exists, which
          // the filter has read-checked, or to whoever wrote the line.
          filenameShown: sql<boolean>`coalesce(${entity.kind} = 'document'
            or ${object.kind} = 'document'
            or ${activity.actorId} = ${viewer.id}, false)`,
          meta: activity.meta,
        })
        .from(activity)
        .leftJoin(user, eq(user.id, activity.actorId))
        .leftJoin(entity, eq(entity.id, activity.subjectEntityId))
        .leftJoin(object, eq(object.id, activity.objectEntityId))
        .where(
          and(
            // What an outside assistant wrote through a token stays in the
            // records' History and off Today.
            sql`${activity.meta} ->> 'viaTokenId' is null`,
            canReadNoteSql(viewer.id, sql`${activity.subjectEntityId}`),
            canReadNoteSql(viewer.id, sql`${activity.objectEntityId}`),
          ),
        )
        .orderBy(desc(activity.at))
        .limit(15),
    )
    return rows.map((r) => {
      // The line's own name for its object: a filed file's name, a deleted
      // note's title (written only for a note that was shared).
      const kept =
        (r.filenameShown ? jsonString(r.meta.filename) : null) ??
        jsonString(r.meta.title)
      return {
        id: r.id,
        verb: r.verb,
        at: r.at.toISOString(),
        actorName: r.actorName ?? 'System',
        subjectId: r.subjectId,
        subjectName: r.subjectReadable ? r.subjectName : null,
        subjectKind: r.subjectKind,
        objectEntityName: r.objectReadable ? r.objectEntityName : null,
        objectKind: r.objectKind,
        objectName: r.objectReadable ? kept : null,
        action: jsonString(r.meta.action),
      }
    })
  },
)
