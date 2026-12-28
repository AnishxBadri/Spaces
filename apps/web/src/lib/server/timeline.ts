import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { entity } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { recordTimelineProgram } from '../timeline/record'
import { jsonString } from '@spaces/core/json'
import { canReadNoteSql } from '@spaces/core/writes/read/can-read-sql'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The timeline server fns. The merged record timeline is its own program;
 * this barrel-exported file holds the auth check and the `Effect.runPromise`
 * seam, and nothing Effect-shaped escapes it.
 */

export const getRecordTimeline = createServerFn()
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    const viewer = await requireUser()
    return Effect.runPromise(recordTimelineProgram(data.entityId, viewer))
  })

/** Workspace-wide recent activity — the Today page's feed. */
export const getWorkspaceActivity = createServerFn().handler(async () => {
  const viewer = await requireUser()
  // canRead over one entity id: vacuous unless it is a note or a file.
  const readable = (id: SQLWrapper) =>
    sql`exists (select 1 from entity e where e.id = ${id} and ${canReadNoteSql(viewer.id)})`
  const rows = await db
    .select({
      id: activity.id,
      verb: activity.verb,
      at: activity.at,
      actorName: user.name,
      subjectId: activity.subjectEntityId,
      subjectName: entity.canonicalName,
      subjectKind: entity.kind,
      meta: activity.meta,
      // A filename in `meta` is shown only beside the file it names, which
      // the filter below has read-checked, or to whoever wrote the line: a
      // deleted file's line names no file to check.
      filenameShown: sql<boolean>`coalesce(${entity.kind} = 'document'
        or exists (select 1 from entity k where k.id = ${activity.objectEntityId} and k.kind = 'document')
        or ${activity.actorId} = ${viewer.id}, false)`,
    })
    .from(activity)
    .leftJoin(user, eq(user.id, activity.actorId))
    .leftJoin(entity, eq(entity.id, activity.subjectEntityId))
    .where(
      and(
        // What an outside assistant wrote through a token stays in the
        // records' History and off Today.
        sql`${activity.meta} ->> 'viaTokenId' is null`,
        // A note or a file the viewer cannot read is no line of theirs, as
        // the subject or as what the verb acted on. Before the limit, so
        // the feed still fills with readable lines.
        readable(activity.subjectEntityId),
        sql`(${activity.objectEntityId} is null or ${readable(activity.objectEntityId)})`,
      ),
    )
    .orderBy(desc(activity.at))
    .limit(15)
  return rows.map((r) => ({
    id: r.id,
    verb: r.verb,
    at: r.at.toISOString(),
    actorName: r.actorName ?? 'System',
    subjectId: r.subjectId,
    subjectName: r.subjectName,
    subjectKind: r.subjectKind,
    // What the verb acted on when it is not a record: a filed file's name,
    // a deleted note's title (written only for a note that was shared).
    objectName:
      (r.filenameShown ? jsonString(r.meta.filename) : null) ??
      jsonString(r.meta.title),
  }))
})
