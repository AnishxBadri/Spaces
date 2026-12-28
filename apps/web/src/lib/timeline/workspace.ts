import { Effect } from 'effect'
import { desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { entity } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { jsonString } from '@spaces/core/json'
import { canReadNoteSql } from '@spaces/core/writes/read/can-read-sql'

/**
 * The workspace's latest activity as Today's Team activity reads it, for one
 * reader: a name reaches them only when they may read what it names. A
 * private note's title or a private file's name, as an entity or as the
 * name its line kept, is the author's alone; a line whose object is gone
 * keeps the name it was written with, as History does.
 * - A `document.deleted` line has no object left to ask, so it prints the
 *   name its writer kept, private or not; the writer decides.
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
          meta: activity.meta,
        })
        .from(activity)
        .leftJoin(user, eq(user.id, activity.actorId))
        .leftJoin(entity, eq(entity.id, activity.subjectEntityId))
        .leftJoin(object, eq(object.id, activity.objectEntityId))
        // What an outside assistant wrote through a token stays in the records'
        // History and off Today.
        .where(sql`${activity.meta} ->> 'viaTokenId' is null`)
        .orderBy(desc(activity.at))
        .limit(15),
    )
    return rows.map((r) => {
      // The line's own name for its object: a filed file's name, a deleted
      // note's title. It names the object, so it follows the object's read.
      const kept = jsonString(r.meta.filename) ?? jsonString(r.meta.title)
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
