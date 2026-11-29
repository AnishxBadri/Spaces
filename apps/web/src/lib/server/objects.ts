import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { attribute, entity, link, objectDef } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import {
  groupReferencedBy,
  referencedByRows,
  requireUser,
  withoutRelations,
} from './shared'
import { pagedListShape, pageOptions } from '#/lib/views/page-input'
import type { IdentityKey } from '@spaces/core/attributes/registry'
import { recordSpaces } from '#/lib/spaces/filed-in'
import { plainRecord } from '@spaces/core/json'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The object registry, read side. One list serves the settings index and the
 * sidebar for custom objects: system rows first (seed order), then user
 * objects by creation.
 */

class ObjectNotFound extends Schema.TaggedError<ObjectNotFound>()(
  'ObjectNotFound',
  { slug: Schema.String, message: Schema.String },
) {}

class ObjectQueryFailed extends Schema.TaggedError<ObjectQueryFailed>()(
  'ObjectQueryFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.records
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ObjectQueryFailed({ cause }),
  })

const listObjectsProgram = Effect.fn('listObjectsProgram')(function* (
  includeArchived: boolean,
) {
  const rows = yield* query(() =>
    db
      .select({
        id: objectDef.id,
        slug: objectDef.slug,
        singular: objectDef.singular,
        plural: objectDef.plural,
        icon: objectDef.icon,
        identityKeys: objectDef.identityKeys,
        isSystem: objectDef.isSystem,
        archived: objectDef.archived,
      })
      .from(objectDef)
      .where(includeArchived ? undefined : eq(objectDef.archived, false))
      .orderBy(asc(objectDef.createdAt)),
  )
  // Live attributes only — archived ones sit in the page's own collapsed
  // section and shouldn't inflate the index count.
  const counts = yield* query(() =>
    db
      .select({
        objectId: attribute.objectId,
        count: sql<number>`count(*)::int`,
      })
      .from(attribute)
      .where(eq(attribute.archived, false))
      .groupBy(attribute.objectId),
  )
  const countBy = new Map(counts.map((c) => [c.objectId, c.count]))
  // System rows first regardless of creation order.
  return rows
    .map((r) => ({ ...r, attributeCount: countBy.get(r.id) ?? 0 }))
    .sort((a, b) => Number(b.isSystem) - Number(a.isSystem))
})

export const listObjects = createServerFn()
  .validator(
    input(
      Schema.UndefinedOr(
        Schema.Struct({ includeArchived: Schema.optional(Schema.Boolean) }),
      ),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    return Effect.runPromise(listObjectsProgram(data?.includeArchived ?? false))
  })

const getObjectProgram = Effect.fn('getObjectProgram')(function* (
  slug: string,
): Effect.fn.Return<
  {
    id: string
    slug: string
    singular: string
    plural: string
    icon: string | null
    identityKeys: Array<IdentityKey>
    /** whether the identity-key declaration is still revisable */
    hasRecords: boolean
    isSystem: boolean
    archived: boolean
  },
  ObjectNotFound | ObjectQueryFailed
> {
  const row = yield* query(() =>
    db
      .select({
        id: objectDef.id,
        slug: objectDef.slug,
        singular: objectDef.singular,
        plural: objectDef.plural,
        icon: objectDef.icon,
        identityKeys: objectDef.identityKeys,
        isSystem: objectDef.isSystem,
        archived: objectDef.archived,
      })
      .from(objectDef)
      .where(eq(objectDef.slug, slug))
      .then((rows) => rows.at(0)),
  )
  if (!row)
    return yield* new ObjectNotFound({ slug, message: 'Object not found' })
  // One record — merged-away included, it still holds values — freezes the
  // identity-key declaration. The page asks here so it
  // can show the rule rather than an error toast.
  const hasRecords = yield* query(() =>
    db
      .select({ id: entity.id })
      .from(entity)
      .where(eq(entity.objectId, row.id))
      .limit(1)
      .then((rows) => rows.length > 0),
  )
  return { ...row, hasRecords }
})

export const getObject = createServerFn()
  .validator(
    input(
      Schema.Struct({
        slug: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(80),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    return Effect.runPromise(getObjectProgram(data.slug))
  })

// ---------------------------------------------------------------------------
// Custom objects: creation, lifecycle, and their records.
// ---------------------------------------------------------------------------

export const createObject = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        singular: Schema.Trim.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(60),
        ),
        plural: Schema.Trim.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(60),
        ),
        icon: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
        /**
         * Opt-in identity. The enum is the two keys the dialog offers;
         * `email` arrives as a free string from anything but the dialog and
         * is refused *by name* in the program, which is where the reason
         * lives.
         */
        identityKeys: Schema.optional(
          Schema.Array(Schema.String.check(Schema.isMaxLength(20))).check(
            Schema.isMaxLength(4),
          ),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    // Reshaping the workspace's vocabulary — admin, like attribute edits.
    const { requireAdmin } = await import('./shared')
    const u = await requireAdmin()
    const { createObjectProgram } =
      await import('@spaces/core/writes/attributes/object-registry')
    const { effectFn } = await import('./effect')
    return effectFn(createObjectProgram)({ ...data, createdBy: u.id })
  })

export const updateObject = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        id: uuid,
        singular: Schema.optional(
          Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
        ),
        plural: Schema.optional(
          Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
        ),
        icon: Schema.optional(
          Schema.NullOr(Schema.String.check(Schema.isMaxLength(40))),
        ),
        archived: Schema.optional(Schema.Boolean),
        /**
         * The whole declaration, not a delta. Applied
         * only while the object has no records; the two keys the dialog
         * offers are narrowed in the program, where the reason lives.
         */
        identityKeys: Schema.optional(
          Schema.Array(Schema.String.check(Schema.isMaxLength(20))).check(
            Schema.isMaxLength(4),
          ),
        ),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const { requireAdmin } = await import('./shared')
    const u = await requireAdmin()
    const { updateObjectProgram } =
      await import('@spaces/core/writes/attributes/object-registry')
    const { effectFn } = await import('./effect')
    // Declaring a key creates an attribute, and an attribute has an author.
    const { identityKeys, ...patch } = data
    return effectFn(updateObjectProgram)(
      identityKeys === undefined
        ? patch
        : { ...patch, identityKeys, declaredBy: u.id },
    )
  })

/**
 * The registry-generated list page's rows: name, values, spaces, added.
 * - The view's conditions, sort, text box and page are compiled into the
 *   `where`; the answer carries `total` (same `where`) and `nextCursor`
 *   (keyset on sort key and id), so the grid holds only the pages it asked for.
 * - `listRecordsProgram` is imported inside the handler: this module is
 *   re-exported by the client-imported barrel.
 */
export const listObjectRecords = createServerFn()
  .validator(
    input(
      Schema.Struct({
        objectId: Schema.String.check(Schema.isUUID()),
        ...pagedListShape,
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { listRecordsProgram } = await import('../views/records')
    const { effectFn } = await import('./effect')
    return effectFn(listRecordsProgram)(
      data.objectId,
      data.conditions ?? [],
      pageOptions(data),
    )
  })

/**
 * A relationship tab's table: the records one of a record's relationship
 * attributes (`slug`) holds, as the target object's list reads them, with
 * the tab's own filter and sort; `relationTableProgram` is imported inside
 * the handler because this module is re-exported by the client barrel.
 */
export const listRelationTable = createServerFn()
  .validator(
    input(
      Schema.Struct({
        recordId: uuid,
        slug: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(64),
        ),
        ...pagedListShape,
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { relationTableProgram } =
      await import('#/lib/records/relation-table')
    const { effectFn } = await import('./effect')
    return effectFn(relationTableProgram)(
      data.recordId,
      data.slug,
      data.conditions ?? [],
      pageOptions(data),
    )
  })

/** The registry-generated record page's data. */
export const getObjectRecord = createServerFn()
  .validator(input(Schema.Struct({ id: uuid })))
  .handler(async ({ data }) => {
    await requireUser()
    const { and: andOp } = await import('drizzle-orm')
    const head = (
      await db
        .select({
          id: entity.id,
          name: entity.canonicalName,
          kind: entity.kind,
          objectId: entity.objectId,
          mergedIntoId: entity.mergedIntoId,
          createdAt: entity.createdAt,
          createdBy: entity.createdBy,
          values: entity.values,
          objectSlug: objectDef.slug,
          objectSingular: objectDef.singular,
          objectPlural: objectDef.plural,
          objectIcon: objectDef.icon,
          objectArchived: objectDef.archived,
        })
        .from(entity)
        .innerJoin(objectDef, eq(objectDef.id, entity.objectId))
        .where(andOp(eq(entity.id, data.id), eq(entity.kind, 'custom')))
    ).at(0)
    if (!head) throw new Error('Record not found')

    const spaces = await recordSpaces(data.id)

    // Outgoing references (this record's reference attributes) → names.
    const outRefs = await db
      .select({
        toId: link.toEntityId,
        name: entity.canonicalName,
        kind: entity.kind,
        objectSlug: objectDef.slug,
      })
      .from(link)
      .innerJoin(entity, eq(entity.id, link.toEntityId))
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(
        andOp(eq(link.fromEntityId, data.id), eq(link.relation, 'references')),
      )
    // Incoming references: who points at this,
    // one details section per referring object and attribute, as on a person.
    // Every relationship this record sits on, both halves; an owner's
    // link that reads as an inverse half here leaves the backlinks.
    const { effectFn } = await import('./effect')
    const { recordRelationsProgram, relationNames } =
      await import('@spaces/core/writes/read/relations')
    const relations = await effectFn(recordRelationsProgram)(data.id)
    const referencedBy = groupReferencedBy(
      withoutRelations(await referencedByRows(data.id), relations),
    )
    const users = await db.select({ id: user.id, name: user.name }).from(user)
    const userNames = Object.fromEntries(users.map((u) => [u.id, u.name]))
    const { recordReadoutsProgram } = await import('../records/readouts')
    const readouts = await effectFn(recordReadoutsProgram)(data.id, new Date())

    return {
      id: head.id,
      name: head.name,
      mergedIntoId: head.mergedIntoId,
      createdAt: head.createdAt.toISOString(),
      createdByName: head.createdBy
        ? (userNames[head.createdBy] ?? null)
        : null,
      values: head.values,
      object: {
        id: head.objectId!,
        slug: head.objectSlug,
        singular: head.objectSingular,
        plural: head.objectPlural,
        icon: head.objectIcon,
        archived: head.objectArchived,
      },
      spaces,
      relations,
      referencedBy,
      readouts,
      refNames: {
        ...relationNames(relations),
        ...Object.fromEntries(
          outRefs.map((r) => [
            r.toId,
            { name: r.name, kind: r.kind, objectSlug: r.objectSlug },
          ]),
        ),
        ...Object.fromEntries(users.map((u) => [u.id, { name: u.name }])),
      },
      userNames,
    }
  })

export const createObjectRecord = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        objectId: uuid,
        name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
        values: Schema.optional(plainRecord(Schema.Unknown)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { createRecordProgram } =
      await import('@spaces/core/writes/attributes/object-registry')
    const { effectFn } = await import('./effect')
    const { enqueueSourceEmbed } = await import('#/lib/ai/enqueue-embed')
    const { reembed, ...born } = await effectFn(createRecordProgram)({
      objectId: data.objectId,
      name: data.name,
      values: data.values,
      actor: { type: 'user', id: u.id },
      source: 'manual',
    })
    // Queued after the commit, here, because core hands the sources back
    // rather than reaching the queue.
    for (const s of reembed) await enqueueSourceEmbed(s)
    return born
  })
