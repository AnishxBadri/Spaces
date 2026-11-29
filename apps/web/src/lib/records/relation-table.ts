import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { attribute, entity, objectDef } from '@spaces/db/schema'
import type { EntityValues } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { coreKindOf } from '@spaces/core/attributes/registry'
import { objectIdForKind } from '@spaces/core/writes/attributes/objects'
import type { Condition } from '@spaces/core/views/filter'
import {
  listCompaniesPageProgram,
  listDealsPageProgram,
  listPeoplePageProgram,
  referenceNamesFor,
  statsFor,
} from '#/lib/views/directory'
import { listRecordsProgram } from '#/lib/views/records'
import type { ListPageOptions } from '#/lib/views/paging'
import type { RowStats } from '#/lib/views/stat-fields'

/**
 * A relationship tab's table: the records on the far side of one of a
 * record's relationship attributes, as the target object's own list reads
 * them, a page at a time.
 * - Which records is the list's own condition on the pair's other half
 *   (`<pair> is <record>`), which reads the same `references` links the
 *   inverse resolver does, so the tab, the rail and the bar's count agree.
 * - The rows, their sort, the tab's filter and the paging are the target
 *   list's (`/people`, `/companies`, the deal and custom-object reads); a
 *   deal or a custom record gains the interaction stats a person's and a
 *   company's rows carry.
 * - Server-only, outside `lib/server/`, so the barrel never ships it.
 */

export class RelationTableRefused extends Schema.TaggedError<RelationTableRefused>()(
  'RelationTableRefused',
  { message: Schema.String },
) {}

export class RelationTableFailed extends Schema.TaggedError<RelationTableFailed>()(
  'RelationTableFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.records
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RelationTableFailed({ cause }),
  })

const NO_STATS: RowStats = {
  lastContact: null,
  lastEmail: null,
  nextMeeting: null,
}

/** One row of the tab's table: what every target's list row holds. */
export type RelationTableRow = {
  id: string
  name: string
  values: EntityValues
  stats: RowStats
  createdAt: string
}

/** The far object: where its rows link, and its noun for `+ Add <noun>`. */
export type RelationTarget = {
  kind: 'company' | 'person' | 'deal' | 'custom'
  objectId: string
  objectSlug: string
  singular: string
  icon: string | null
}

/** One attribute of an object, with its pair and the pair's object. */
const pairOf = Effect.fn('pairOf')(function* (recordId: string, slug: string) {
  const record = (yield* query(() =>
    db
      .select({ kind: entity.kind, objectId: entity.objectId })
      .from(entity)
      .where(eq(entity.id, recordId)),
  )).at(0)
  if (!record)
    return yield* new RelationTableRefused({ message: 'Record not found' })
  const core = record.kind
  const objectId =
    record.objectId ??
    (core === 'company' || core === 'person' || core === 'deal'
      ? yield* objectIdForKind(core)
      : null)
  if (objectId === null)
    return yield* new RelationTableRefused({ message: 'Record has no object' })
  const def = (yield* query(() =>
    db
      .select({ type: attribute.type, options: attribute.options })
      .from(attribute)
      .where(
        and(
          eq(attribute.objectId, objectId),
          eq(attribute.slug, slug),
          eq(attribute.archived, false),
        ),
      ),
  )).at(0)
  const pairId = def?.options.inverseOf
  if (def?.type !== 'record_reference' || pairId === undefined)
    return yield* new RelationTableRefused({
      message: `${slug} is not a relationship`,
    })
  const pair = (yield* query(() =>
    db
      .select({
        slug: attribute.slug,
        archived: attribute.archived,
        objectId: objectDef.id,
        objectSlug: objectDef.slug,
        isSystem: objectDef.isSystem,
        singular: objectDef.singular,
        icon: objectDef.icon,
      })
      .from(attribute)
      .innerJoin(objectDef, eq(objectDef.id, attribute.objectId))
      .where(eq(attribute.id, pairId)),
  )).at(0)
  if (!pair || pair.archived)
    return yield* new RelationTableRefused({
      message: `${slug} has no live pair`,
    })
  const target: RelationTarget = {
    kind:
      coreKindOf({ slug: pair.objectSlug, isSystem: pair.isSystem }) ??
      'custom',
    objectId: pair.objectId,
    objectSlug: pair.objectSlug,
    singular: pair.singular,
    icon: pair.icon,
  }
  return { pairSlug: pair.slug, target }
})

/** The target list's page for a condition set, as the tab's rows. */
const pageOf = Effect.fn('pageOf')(function* (
  target: RelationTarget,
  conditions: Array<Condition>,
  options: ListPageOptions,
) {
  switch (target.kind) {
    case 'person':
      return yield* listPeoplePageProgram(conditions, options)
    case 'company':
      return yield* listCompaniesPageProgram(conditions, options)
    case 'deal': {
      const page = yield* listDealsPageProgram(conditions, options)
      return { ...page, refNames: {} }
    }
    case 'custom':
      return yield* listRecordsProgram(target.objectId, conditions, options)
  }
})

export const relationTableProgram = Effect.fn('relationTableProgram')(
  function* (
    recordId: string,
    slug: string,
    conditions: Array<Condition>,
    options: ListPageOptions,
  ) {
    const { pairSlug, target } = yield* pairOf(recordId, slug)
    const page = yield* pageOf(
      target,
      [{ slug: pairSlug, op: 'is', value: recordId }, ...conditions],
      options,
    )
    const ids = page.rows.map((r) => r.id)
    const [stats, refs, users] = yield* query(() =>
      Promise.all([
        statsFor(ids),
        referenceNamesFor(ids),
        db.select({ id: user.id, name: user.name }).from(user),
      ]),
    )
    const rows: Array<RelationTableRow> = page.rows.map((r) => ({
      id: r.id,
      name: r.name,
      values: r.values,
      stats: stats.get(r.id) ?? NO_STATS,
      createdAt: r.createdAt,
    }))
    return {
      target,
      rows,
      total: page.total,
      nextCursor: page.nextCursor,
      refNames: {
        ...page.refNames,
        ...refs,
        ...Object.fromEntries(users.map((u) => [u.id, { name: u.name }])),
      },
    }
  },
)
