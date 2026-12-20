import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'

/**
 * A space a read is narrowed to, resolved: its id and ltree path, and
 * whether a filing in any space below it counts too.
 */
export type SpaceScope = {
  id: string
  path: string
  includeDescendants: boolean
}

/**
 * The entity `entityId` (an expression in the outer query) is filed in the
 * space, or with descendants in any space whose path sits under it. A
 * filing in an archived subspace still counts.
 */
export const filedInSpaceSql = (entityId: SQL, at: SpaceScope): SQL =>
  at.includeDescendants
    ? sql`exists (select 1 from "entity_space" fs join "space" fsp on fsp.entity_id = fs.space_id where fs.entity_id = ${entityId} and fsp.path <@ ${at.path}::ltree)`
    : sql`exists (select 1 from "entity_space" fs where fs.entity_id = ${entityId} and fs.space_id = ${at.id}::uuid)`

/**
 * The entity is filed in the space, or is filed on a record that is: a note
 * or a file belongs where the record it is filed on belongs. A chunk carries
 * no space path, so search reads the filings at query time.
 */
export const belongsInSpaceSql = (entityId: SQL, at: SpaceScope): SQL =>
  sql`(${filedInSpaceSql(entityId, at)} or exists (select 1 from "link" fl where fl.from_entity_id = ${entityId} and fl.relation = 'tagged_in' and ${filedInSpaceSql(sql`fl.to_entity_id`, at)}))`

/** The task `taskId` is about a record filed in the space. */
export const taskInSpaceSql = (taskId: SQL, at: SpaceScope): SQL =>
  sql`exists (select 1 from "task_entity" ft where ft.task_id = ${taskId} and ${filedInSpaceSql(sql`ft.entity_id`, at)})`
