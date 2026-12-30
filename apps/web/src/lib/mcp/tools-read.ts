import { fitsNowhereLine, fitsNowhereProgram } from '#/lib/spaces/fits-nowhere'
import { Effect, Option, Schema } from 'effect'
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import {
  attribute,
  entity,
  entitySpace,
  objectDef,
  space,
  workspace,
} from '@spaces/db/schema'
import { holding, investment } from '@spaces/db/schema/portfolio'
import type { AttributeOptions, EntityValues } from '@spaces/db/schema'
import { CORE_OBJECTS, finite, int } from '@spaces/core/attributes/registry'
import type { IdentityKey } from '@spaces/core/attributes/registry'
import type { HoldingMetrics } from '@spaces/core/portfolio/metrics'
import type { Ownership } from '@spaces/core/portfolio/ownership'
import { liveAt } from '@spaces/core/portfolio/reversal'
import {
  resolveSensitivity,
  workspaceDefaultOf,
} from '@spaces/core/ai/sensitivity'
import { sensitivityFor } from '@spaces/core/writes/ai/sensitivity-for'
import { liveCriteria } from '@spaces/core/writes/standing/read'
import { liveSpaceSql } from '#/lib/spaces/live'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { filedInSpaceSql } from '@spaces/core/writes/read/in-space-sql'
import { loadHoldingDetail, loadPortfolio } from '#/lib/portfolio/detail'
import type { Condition, ConditionOp } from '@spaces/core/views/filter'
import { searchAllProgram } from '#/lib/search/query'
import type { SearchHit, SearchParent } from '#/lib/search/query'
import { compileViewWhere, scopeOf, viewLensProgram } from '#/lib/views/counts'
import type { ViewLens } from '#/lib/views/counts'
import {
  clampLimit,
  orderByPage,
  planSort,
  sortKeyColumn,
} from '#/lib/views/paging'
import type { SortPlan } from '#/lib/views/paging'
import { interactionStatAt, interactionStatDay } from '#/lib/views/resolve'
import { listScope } from '#/lib/views/scope'
import type { FieldResolver } from '#/lib/views/sql'
import { interactionStatField } from '#/lib/views/stat-fields'
import type { InteractionStatField } from '#/lib/views/stat-fields'
import type { SQL } from 'drizzle-orm'
import { ISO_DAY } from './input-schema'
import { spaceOutline } from './space-map'
import type { MapSpace, SpaceMap } from './space-map'
import {
  McpToolQueryFailed,
  McpToolRefused,
  resolveEntityRefProgram,
} from '@spaces/core/writes/read/record'
import { appOrigin, recordUrl } from './record-url'
import { offsetField, pageMore } from './paging'
import type { PageMore } from './paging'

/**
 * The MCP surface's read tools beyond `get_record`:
 *
 * - `search_records(query, object?, space?)` — Cmd-K's search,
 *   `searchAllProgram`, run as the token's user; `space` resolves as
 *   `query_records`' space condition does and narrows every lane. canRead
 *   is the program's own: the private-note carve-out is in its SQL on every
 *   lane that can reach a note, keyed on the user id handed in, so the
 *   assistant sees what its owner's palette shows.
 *   It always asks for the semantic lane, as the palette's settled second
 *   wave does; with no embedding pin (or a provider that fails) the program
 *   answers the lexical statement, so the tool never needs a provider.
 * - `list_registry(object?)` — the object registry: every live object, and
 *   under each its live attributes in registry order with their per-type
 *   config (select/status options, reference targets, currency codes). Read
 *   from the database on every call, so an object or attribute created a
 *   minute ago is in the next answer with no restart.
 * - `query_records(object, conditions, sort, limit, offset)` — the views
 *   compiler behind a door: computed filters, order and counts, paged by
 *   offset in the plan's order with the id last.
 * - `portfolio_summary(asOf?)` and `holding_detail(holdingId, asOf?)` — the
 *   portfolio loaders and the pure libs, so money is computed too; sensitive
 *   holdings are absent.
 * - `list_spaces(under?, depth?, budget?)` — the live space tree as an
 *   outline with rolled-up company counts, folded to a character budget.
 *
 * Nothing here writes. `object` is spoken the way a person names it — the
 * slug, the singular or the plural, in any case — so "Fund" and "funds"
 * both find the Funds object.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpToolQueryFailed({ cause }),
  })

type Reader = { id: string }

type LiveObject = {
  id: string
  slug: string
  singular: string
  plural: string
  isSystem: boolean
  identityKeys: Array<IdentityKey>
}

/** Live (unarchived) objects, system rows first, then by creation. */
const liveObjects = Effect.fn('liveObjects')(function* (): Effect.fn.Return<
  Array<LiveObject>,
  McpToolQueryFailed
> {
  const rows = yield* query(() =>
    db
      .select({
        id: objectDef.id,
        slug: objectDef.slug,
        singular: objectDef.singular,
        plural: objectDef.plural,
        isSystem: objectDef.isSystem,
        identityKeys: objectDef.identityKeys,
      })
      .from(objectDef)
      .where(eq(objectDef.archived, false))
      .orderBy(asc(objectDef.createdAt), asc(objectDef.slug)),
  )
  return [...rows].sort((a, b) => Number(b.isSystem) - Number(a.isSystem))
})

/**
 * One object by slug, singular or plural, case-insensitively. An unknown
 * name refuses with the slugs there are, so the assistant can ask again.
 */
const pickObject = (
  objects: ReadonlyArray<LiveObject>,
  ref: string,
): Effect.Effect<LiveObject, McpToolRefused> => {
  const wanted = ref.trim().toLowerCase()
  const hit = objects.find((o) =>
    [o.slug, o.singular, o.plural].some((n) => n.toLowerCase() === wanted),
  )
  return hit
    ? Effect.succeed(hit)
    : Effect.fail(
        new McpToolRefused({
          message: `No object "${ref.trim()}" — the objects are: ${objects
            .map((o) => o.slug)
            .join(', ')}`,
        }),
      )
}

/**
 * Each record's page in the app, read from its kind and object: for a
 * result that names a record by id alone. An id with no row maps to null.
 */
export const recordUrlsProgram = Effect.fn('recordUrlsProgram')(function* (
  ids: ReadonlyArray<string>,
): Effect.fn.Return<Map<string, string | null>, McpToolQueryFailed> {
  if (ids.length === 0) return new Map()
  const rows = yield* query(() =>
    db
      .select({ id: entity.id, kind: entity.kind, objectSlug: objectDef.slug })
      .from(entity)
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(inArray(entity.id, [...new Set(ids)])),
  )
  const origin = appOrigin()
  return new Map(rows.map((r) => [r.id, recordUrl(r, origin)] as const))
})

/** A search hit and the record its file is filed on, each with its page. */
export type McpSearchHit = SearchHit & {
  url: string | null
  parent: (SearchParent & { url: string | null }) | null
}

export const searchRecordsProgram = Effect.fn('searchRecordsProgram')(
  function* (
    reader: Reader,
    input: {
      query: string
      object?: string | undefined
      space?: SpaceCondition | undefined
    },
  ): Effect.fn.Return<
    Array<McpSearchHit>,
    McpToolRefused | McpToolQueryFailed
  > {
    const narrowed =
      input.object === undefined
        ? null
        : yield* pickObject(yield* liveObjects(), input.object)
    const filed =
      input.space === undefined
        ? null
        : {
            ...(yield* resolveSpaceProgram(input.space.id)),
            includeDescendants: input.space.includeDescendants ?? true,
          }
    const hits = yield* searchAllProgram({
      userId: reader.id,
      q: input.query,
      semantic: true,
      ...(narrowed === null ? {} : { objectId: narrowed.id }),
      ...(filed === null ? {} : { space: filed }),
    }).pipe(Effect.mapError((e) => new McpToolQueryFailed({ cause: e })))
    const origin = appOrigin()
    return hits.map((h) => ({
      ...h,
      // A task lands on Tasks with its row in focus, as Cmd-K sends it.
      url: recordUrl(
        h.rowKind === 'task'
          ? { kind: 'task', id: h.id }
          : { kind: h.kind, id: h.id, objectSlug: h.objectSlug },
        origin,
      ),
      parent:
        h.parent === null
          ? null
          : { ...h.parent, url: recordUrl(h.parent, origin) },
    }))
  },
)

export type RegistryAttribute = {
  id: string
  slug: string
  name: string
  description: string | null
  type: string
  isSystem: boolean
  /**
   * The slug of the object a `record_reference` points at; null for every
   * other type, and for a reference whose target is gone.
   */
  target: string | null
  /** Per-type config as stored: options, target, multi, code, max, default. */
  options: AttributeOptions
}

export type RegistryObject = {
  id: string
  slug: string
  singular: string
  plural: string
  isSystem: boolean
  identityKeys: Array<IdentityKey>
  attributes: Array<RegistryAttribute>
}

export const listRegistryProgram = Effect.fn('listRegistryProgram')(
  function* (input: {
    object?: string | undefined
  }): Effect.fn.Return<
    Array<RegistryObject>,
    McpToolRefused | McpToolQueryFailed
  > {
    const objects = yield* liveObjects()
    const shown =
      input.object === undefined
        ? objects
        : [yield* pickObject(objects, input.object)]
    // Reference targets are named by slug, archived objects included: a
    // reference into an archived object still stores its ids.
    const slugById = new Map(
      (yield* query(() =>
        db.select({ id: objectDef.id, slug: objectDef.slug }).from(objectDef),
      )).map((o) => [o.id, o.slug] as const),
    )
    const targetOf = (options: AttributeOptions): string | null =>
      options.targetObjectId !== undefined
        ? (slugById.get(options.targetObjectId) ?? null)
        : options.targetKind !== undefined
          ? CORE_OBJECTS[options.targetKind].slug
          : null
    // Live attributes in registry order — the filter and order the write
    // path validates against (`getRegistryByObjectId`), read in one query
    // for every object shown, with the description that reader leaves out.
    const defs =
      shown.length === 0
        ? []
        : yield* query(() =>
            db
              .select({
                id: attribute.id,
                objectId: attribute.objectId,
                slug: attribute.slug,
                name: attribute.name,
                description: attribute.description,
                type: attribute.type,
                isSystem: attribute.isSystem,
                options: attribute.options,
              })
              .from(attribute)
              .where(
                and(
                  inArray(
                    attribute.objectId,
                    shown.map((o) => o.id),
                  ),
                  eq(attribute.archived, false),
                ),
              )
              .orderBy(asc(attribute.sortOrder), asc(attribute.createdAt)),
          )
    return shown.map((o) => ({
      ...o,
      attributes: defs
        .filter((d) => d.objectId === o.id)
        .map((d) => ({
          id: d.id,
          slug: d.slug,
          name: d.name,
          description: d.description,
          type: d.type,
          isSystem: d.isSystem,
          target: d.type === 'record_reference' ? targetOf(d.options) : null,
          options: d.options,
        })),
    }))
  },
)

// ---------------------------------------------------------------------------
// query_records

/**
 * The interaction-stat columns `query_records` names beside attributes,
 * read from `interaction_stat` through the compiler's helpers.
 * - A registry attribute with the same slug wins.
 * - The list pages' `stat:` slugs are accepted too.
 */
export const QUERY_STATS: ReadonlyMap<
  string,
  Pick<InteractionStatField, 'kind' | 'at'>
> = new Map([
  ['last_interaction', { kind: 'any', at: 'last' }],
  ['first_email', { kind: 'email', at: 'first' }],
  ['last_email', { kind: 'email', at: 'last' }],
  ['next_meeting', { kind: 'any', at: 'next' }],
])

/** At most this many rows per call; a larger `limit` is clamped. */
export const QUERY_RECORDS_MAX = 200

const STAT_NAMES = [...QUERY_STATS.keys()].join(', ')

const CONDITION_OPS = [
  'is',
  'is_not',
  'contains',
  'empty',
  'not_empty',
  'gt',
  'lt',
] as const satisfies ReadonlyArray<ConditionOp>

const nonEmpty = Schema.String.check(Schema.isMinLength(1))

const conditionValue = Schema.Union([
  Schema.String,
  Schema.Number.check(finite),
  Schema.Boolean,
  Schema.Null,
  Schema.mutable(Schema.Array(Schema.String)),
])
const opCondition = Schema.Struct({
  op: Schema.Literals(CONDITION_OPS),
  value: Schema.optional(conditionValue),
})
/** A space by id or exact name, and whether the spaces below it count. */
export const spaceCondition = Schema.Struct({
  id: nonEmpty,
  includeDescendants: Schema.optional(Schema.Boolean),
})
export type SpaceCondition = typeof spaceCondition.Type

const decodeConditionValue = Schema.decodeUnknownOption(conditionValue)
const decodeOpCondition = Schema.decodeUnknownOption(opCondition)
const decodeSpaceCondition = Schema.decodeUnknownOption(spaceCondition)

/** The tool's input, decoded at the MCP boundary and listed from here. */
export const queryRecordsInput = Schema.Struct({
  object: nonEmpty.annotate({
    description:
      'An object’s slug, singular or plural name (see list_registry): companies, people, deals or a custom object',
  }),
  conditions: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        space: Schema.optional(
          spaceCondition.annotate({
            description:
              'Records filed in this space (its id, or its exact name). includeDescendants, default true, also takes records filed in any space below it',
          }),
        ),
      }),
      // The rest names `spaceCondition` too only so the index signature
      // admits `space`; `splitConditions` refuses it on any other key.
      [
        Schema.Record(
          Schema.String,
          Schema.Union([
            conditionValue,
            opCondition,
            Schema.Array(opCondition).check(Schema.isMinLength(1)),
            spaceCondition,
          ]),
        ),
      ],
    ).annotate({
      description: `{[attribute slug]: value | {op, value} | [{op, value}, …]}, all ANDed; a bare value means op "is". Ops: is, is_not, contains, empty, not_empty (no value), gt, lt. Select and status values are option ids (see list_registry). Also the interaction columns ${STAT_NAMES}, compared as YYYY-MM-DD days`,
    }),
  ),
  sort: Schema.optional(
    Schema.Struct({
      by: nonEmpty.annotate({
        description: `An attribute flagged filterable or sortable, or one of ${STAT_NAMES}`,
      }),
      direction: Schema.optional(Schema.Literals(['asc', 'desc'])),
    }).annotate({
      description: 'Default: newest records first. Empty values sort last',
    }),
  ),
  limit: Schema.optional(
    Schema.Number.check(int, Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: `Rows to return; default 50, at most ${String(QUERY_RECORDS_MAX)} (more is clamped)`,
    }),
  ),
  offset: offsetField('Rows'),
})
export type QueryRecordsInput = typeof queryRecordsInput.Type

export type QueryRecordsRow = {
  id: string
  name: string
  /** Stored attribute values keyed by slug, as get_record reads them. */
  values: EntityValues
  /** The sort key as text; null when the record has none. */
  sortValue: string | null
  /** The record's page in the app. */
  url: string | null
}

export type QueryRecordsResult = PageMore & {
  object: string
  /** Every readable record that matches, not only the rows returned. */
  total: number
  rows: Array<QueryRecordsRow>
}

type FiledSpace = { id: string; path: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A space by id or exact name; a shared name refuses with the candidates. */
export const resolveSpaceProgram = Effect.fn('resolveSpaceProgram')(function* (
  ref: string,
): Effect.fn.Return<FiledSpace, McpToolRefused | McpToolQueryFailed> {
  const wanted = ref.trim()
  const rows = yield* query(() =>
    db
      .select({ id: space.entityId, path: space.path })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(
        UUID.test(wanted)
          ? eq(space.entityId, wanted.toLowerCase())
          : and(
              isNull(entity.mergedIntoId),
              sql`lower(${entity.canonicalName}) = lower(${wanted})`,
            ),
      )
      .orderBy(asc(space.path)),
  )
  const only = rows.at(0)
  if (!only)
    return yield* new McpToolRefused({ message: `No space "${wanted}"` })
  if (rows.length > 1)
    return yield* new McpToolRefused({
      message: `${rows.length} spaces are named "${wanted}" — ask again by id: ${rows
        .map((r) => `${r.path} (${r.id})`)
        .join('; ')}`,
    })
  return only
})

/**
 * Filed in the space, or with descendants in any space whose path sits
 * under it — ancestor visibility, one `exists` per row.
 */
export const inSpaceSql = (at: FiledSpace, includeDescendants: boolean): SQL =>
  filedInSpaceSql(sql`${entity.id}`, { ...at, includeDescendants })

/** canRead as the reader, in the `where`, so rows and total agree. */
export const canReadRecordSql = (userId: string): SQL =>
  sql`exists (select 1 from ${entity} e where e.id = ${entity.id} and ${canReadNoteSql(userId)})`

type SpaceFilter = { ref: string; includeDescendants: boolean }

/**
 * The keyed conditions as the compiler's list, with `space` set apart. A
 * value it cannot read refuses, naming its key; nothing is dropped.
 */
function splitConditions(
  conditions: QueryRecordsInput['conditions'],
): { list: Array<Condition>; filed: SpaceFilter | null } | { refused: string } {
  const list: Array<Condition> = []
  let filed: SpaceFilter | null = null
  for (const [slug, raw] of Object.entries(conditions ?? {})) {
    if (slug === 'space') {
      const parsed = decodeSpaceCondition(raw)
      if (Option.isNone(parsed))
        return { refused: 'The space condition takes {id, includeDescendants}' }
      filed = {
        ref: parsed.value.id,
        includeDescendants: parsed.value.includeDescendants ?? true,
      }
      continue
    }
    const each =
      Array.isArray(raw) && raw.some((x) => typeof x === 'object') ? raw : [raw]
    for (const c of each) {
      const withOp = decodeOpCondition(c)
      const bare = decodeConditionValue(c)
      if (Option.isSome(withOp)) {
        const { op, value } = withOp.value
        list.push(value === undefined ? { slug, op } : { slug, op, value })
      } else if (Option.isSome(bare))
        list.push({ slug, op: 'is', value: bare.value })
      else
        return {
          refused: `The condition on "${slug}" is not a value, {op, value} or a list of them`,
        }
    }
  }
  return { list, filed }
}

/**
 * The list pages' resolver (live attributes, `stat:` slugs), then the stat
 * names above as their UTC day, as a `stat:` condition reads.
 */
const toolResolver =
  (lens: ViewLens): FieldResolver =>
  (slug) => {
    const own = lens.resolve(slug)
    if (own) return own
    const stat = QUERY_STATS.get(slug)
    return stat ? { expr: interactionStatDay(stat), type: 'date' } : null
  }

/** The order asked for, or a refusal naming what this object can sort on. */
function planToolSort(
  sort: QueryRecordsInput['sort'],
  lens: ViewLens,
  sortable: ReadonlyArray<string>,
  objectSlug: string,
): Effect.Effect<SortPlan, McpToolRefused> {
  if (sort === undefined) return Effect.succeed(planSort(null, lens.resolve))
  const by = sort.by.trim()
  const desc = sort.direction === 'desc'
  if (sortable.includes(by))
    return Effect.succeed(planSort({ id: `attr:${by}`, desc }, lens.resolve))
  if (interactionStatField(by))
    return Effect.succeed(planSort({ id: by, desc }, lens.resolve))
  const known = lens.resolve(by) !== null
  const stat = QUERY_STATS.get(by)
  if (!known && stat)
    return Effect.succeed({
      expr: interactionStatAt(stat),
      cast: 'timestamptz',
      desc,
    })
  const why = known
    ? `"${by}" is not flagged filterable or sortable on ${objectSlug}`
    : `No attribute "${by}" on ${objectSlug}`
  return Effect.fail(
    new McpToolRefused({
      message: `${why} — sort by one of: ${[...sortable, STAT_NAMES].join(', ')}`,
    }),
  )
}

/** One statement's worth of query, compiled; nothing has run. */
export type CompiledRecordQuery = {
  object: LiveObject
  where: SQL
  plan: SortPlan
  limit: number
  /** Rows skipped before the page, in the plan's order (the id last). */
  offset: number
}

/** The page statement, unexecuted, so a plan test can EXPLAIN it. */
export const recordsPageStatement = (q: CompiledRecordQuery) =>
  db
    .select({
      id: entity.id,
      name: entity.canonicalName,
      values: entity.values,
      sortValue: sortKeyColumn(q.plan),
    })
    .from(entity)
    .where(q.where)
    .orderBy(orderByPage(q.plan))
    .limit(q.limit)
    .offset(q.offset)

/**
 * Conditions, space and sort compiled over the object's list scope as the
 * reader. The `where` is the counts compiler's (`compileViewWhere` inside
 * `listScope`) plus the space and canRead clauses, and `total` counts it.
 * - An unknown slug refuses, naming it; it never widens the set.
 */
export const compileRecordQueryProgram = Effect.fn('compileRecordQueryProgram')(
  function* (
    reader: Reader,
    input: QueryRecordsInput,
  ): Effect.fn.Return<
    CompiledRecordQuery,
    McpToolRefused | McpToolQueryFailed
  > {
    const object = yield* pickObject(yield* liveObjects(), input.object)
    const lens = yield* viewLensProgram(object.id).pipe(
      Effect.mapError((e) => new McpToolQueryFailed({ cause: e })),
    )
    const split = splitConditions(input.conditions)
    if ('refused' in split)
      return yield* new McpToolRefused({ message: split.refused })
    const { list, filed } = split

    const compiled = compileViewWhere(list, {
      ...lens,
      resolve: toolResolver(lens),
    })
    if ('lost' in compiled)
      return yield* new McpToolRefused({
        message: compiled.archived
          ? `Cannot filter on "${compiled.lost}": it is archived on ${object.slug}`
          : `No attribute "${compiled.lost}" on ${object.slug} — see list_registry, or use ${STAT_NAMES}`,
      })

    const sortable = (yield* query(() =>
      db
        .select({ slug: attribute.slug })
        .from(attribute)
        .where(
          and(
            eq(attribute.objectId, object.id),
            eq(attribute.archived, false),
            or(eq(attribute.filterable, true), eq(attribute.sortable, true)),
          ),
        )
        .orderBy(asc(attribute.sortOrder), asc(attribute.createdAt)),
    )).map((a) => a.slug)
    const plan = yield* planToolSort(input.sort, lens, sortable, object.slug)

    const inSpace =
      filed === null
        ? undefined
        : inSpaceSql(
            yield* resolveSpaceProgram(filed.ref),
            filed.includeDescendants,
          )
    return {
      object,
      where:
        and(
          listScope(scopeOf(object)),
          compiled.where,
          inSpace,
          canReadRecordSql(reader.id),
        ) ?? sql`true`,
      plan,
      limit: Math.min(clampLimit(input.limit), QUERY_RECORDS_MAX),
      offset: input.offset ?? 0,
    }
  },
)

export const queryRecordsProgram = Effect.fn('queryRecordsProgram')(function* (
  reader: Reader,
  input: QueryRecordsInput,
): Effect.fn.Return<QueryRecordsResult, McpToolRefused | McpToolQueryFailed> {
  const q = yield* compileRecordQueryProgram(reader, input)
  const rows = yield* query(() => recordsPageStatement(q))
  const counted = yield* query(() =>
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(entity)
      .where(q.where),
  )
  const { kind } = scopeOf(q.object)
  const origin = appOrigin()
  const total = counted.at(0)?.total ?? 0
  return {
    object: q.object.slug,
    total,
    ...pageMore(q.offset, rows.length, total),
    rows: rows.map((r) => ({
      ...r,
      url: recordUrl({ kind, id: r.id, objectSlug: q.object.slug }, origin),
    })),
  }
})

// ---------------------------------------------------------------------------
// list_spaces

/** The outline, and beside it each line's space with its page. */
export type SpaceMapAnswer = SpaceMap & {
  links: Array<{ id: string; name: string; url: string | null }>
}

/**
 * The live space tree from the top, or from `under`, as `spaceOutline`
 * prints it. Two statements for the whole tree, never one per space.
 * - Sensitivity is `resolveSensitivity` over each space's own flag, its
 *   ancestors' and the workspace default, read from the same rows.
 * - A space's count is the live companies filed in it or below it, each
 *   once, an `adjacent` filing never. A filing in a sensitive space adds to no count, so an ancestor's
 *   number says nothing about what a sensitive branch holds.
 */
export const spaceMapProgram = Effect.fn('spaceMapProgram')(function* (input: {
  under: string | undefined
  depth: number
  budget: number
  brief?: boolean
}): Effect.fn.Return<SpaceMapAnswer, McpToolRefused | McpToolQueryFailed> {
  const from =
    input.under === undefined
      ? undefined
      : yield* resolveSpaceProgram(input.under)
  const anc = alias(space, 'anc')
  const [rows, counts] = yield* Effect.all(
    [
      query(() =>
        db
          .select({
            id: space.entityId,
            name: entity.canonicalName,
            path: space.path,
            parentId: space.parentId,
            own: entity.sensitive,
            criteria: liveCriteria(space.entityId),
            workspaceDefault: sql<
              string | null
            >`(select ${workspace.settings} ->> 'sensitivity_default' from ${workspace} limit 1)`,
          })
          .from(space)
          .innerJoin(entity, eq(entity.id, space.entityId))
          .where(liveSpaceSql),
      ),
      query(() =>
        db
          .select({
            spaceId: anc.entityId,
            n: sql<number>`count(distinct ${entitySpace.entityId})::int`,
          })
          .from(entitySpace)
          .innerJoin(entity, eq(entity.id, entitySpace.entityId))
          .innerJoin(space, eq(space.entityId, entitySpace.spaceId))
          // The filed space is live, so every space above it is too.
          .innerJoin(anc, sql`${anc.path} @> ${space.path}`)
          .where(
            and(
              eq(entity.kind, 'company'),
              // An adjacent filing counts nowhere.
              eq(entitySpace.strength, 'does'),
              isNull(entity.mergedIntoId),
              isNull(entity.archivedAt),
              liveSpaceSql,
              sql`not exists (
                select 1 from space up join entity ue on ue.id = up.entity_id
                where up.path @> ${space.path} and ue.sensitive
              )`,
            ),
          )
          .groupBy(anc.entityId),
      ),
    ],
    { concurrency: 'unbounded' },
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  const companies = new Map(counts.map((c) => [c.spaceId, c.n]))
  const workspaceDefault = workspaceDefaultOf(rows.at(0)?.workspaceDefault)
  if (from !== undefined && !byId.has(from.id))
    return yield* new McpToolRefused({
      message: `The space "${input.under?.trim() ?? ''}" is archived`,
    })
  const reach =
    from === undefined
      ? rows
      : rows.filter(
          (r) => r.path === from.path || r.path.startsWith(`${from.path}.`),
        )
  // Nearest first, as `resolveSensitivity` reads a record's spaces.
  const ancestorsOf = (id: string) => {
    const up: Array<{ name: string; sensitive: boolean }> = []
    for (
      let at = byId.get(id)?.parentId ?? null;
      at !== null;
      at = byId.get(at)?.parentId ?? null
    ) {
      const r = byId.get(at)
      if (r === undefined) break
      up.push({ name: r.name, sensitive: r.own })
    }
    return up
  }
  const map = spaceOutline(
    reach.map((r): MapSpace => ({
      id: r.id,
      name: r.name,
      parentId: r.id === from?.id ? null : r.parentId,
      companies: companies.get(r.id) ?? 0,
      criteria: r.criteria,
      sensitive:
        resolveSensitivity({
          own: r.own,
          spaces: ancestorsOf(r.id),
          binding: null,
          workspaceDefault,
        }).sensitivity === 'sensitive',
    })),
    { depth: input.depth, budget: input.budget, brief: input.brief === true },
  )
  // The full map ends by saying how many companies the map has no place
  // for; the brief one the instructions carry is the tree alone.
  const nowhere =
    input.brief === true
      ? null
      : fitsNowhereLine(
          (yield* fitsNowhereProgram().pipe(
            Effect.mapError((cause) => new McpToolQueryFailed({ cause })),
          )).count,
        )
  const origin = appOrigin()
  return {
    ...map,
    outline: nowhere === null ? map.outline : `${map.outline}\n${nowhere}`,
    links: map.lines.map((l) => ({
      ...l,
      url: recordUrl({ kind: 'space', id: l.id }, origin),
    })),
  }
})

// ---------------------------------------------------------------------------
// portfolio_summary and holding_detail

const asOfDay = Schema.String.check(
  Schema.isPattern(ISO_DAY, { message: 'Expected YYYY-MM-DD' }),
).annotate({
  description:
    'As-of day, YYYY-MM-DD: events dated after it are left out, and a void written after it had not happened yet. Omit for everything',
})

/** `portfolio_summary`'s input, decoded at the MCP boundary. */
export const portfolioSummaryInput = Schema.Struct({
  asOf: Schema.optional(asOfDay),
})

/** `holding_detail`'s input, decoded at the MCP boundary. */
export const holdingDetailInput = Schema.Struct({
  holdingId: nonEmpty.annotate({
    description:
      'The holding’s id, as portfolio_summary lists it, or the exact name of its company (case is ignored)',
  }),
  asOf: Schema.optional(asOfDay),
})

/** The money a holding or the book is read as, in `currency`. */
export type PortfolioFigures = {
  currency: string
  /** cost basis */
  invested: number
  /** what is still held: the latest mark, or cost when never marked */
  value: number
  /** cash returned */
  distributions: number
  tvpi: number | null
  dpi: number | null
  /** gross XIRR, annualized: 0.15 is 15% */
  irr: number | null
}

export type HoldingFigures = PortfolioFigures & {
  lastMarkDate: string | null
  writtenOff: boolean
}

type MissingRate = { currency: string; date: string }

export type SummaryHolding = {
  holdingId: string
  /** The holding's page in the app. */
  url: string | null
  companyId: string
  companyName: string
  openedAt: string
  /** null when a rate the holding needs is missing — see `missingRates` */
  figures: HoldingFigures | null
  missingRates: Array<MissingRate>
}

export type PortfolioSummary = {
  asOf: string | null
  baseCurrency: string
  /** the book in base currency; holdings missing a rate are left out of it */
  total: PortfolioFigures & {
    excludedForMissingRates: Array<{ holdingId: string; companyName: string }>
  }
  holdings: Array<SummaryHolding>
}

const figuresOf = (m: HoldingMetrics): HoldingFigures => ({
  currency: m.currency,
  invested: m.costBasis,
  value: m.unrealized,
  distributions: m.realized,
  tvpi: m.tvpi,
  dpi: m.dpi,
  irr: m.grossXirr,
  lastMarkDate: m.lastMarkDate,
  writtenOff: m.writtenOff,
})

/**
 * Holdings whose company, or a deal one of its checks cites, resolves
 * sensitive by `sensitivityFor` — the egress rule. An MCP answer leaves the
 * box, so these are absent from both portfolio tools.
 */
const sensitiveHoldingsProgram = Effect.fn('sensitiveHoldingsProgram')(
  function* (only?: string): Effect.fn.Return<Set<string>, McpToolQueryFailed> {
    const companies = yield* query(() =>
      db
        .select({ id: holding.id, entityId: holding.companyId })
        .from(holding)
        .where(only === undefined ? undefined : eq(holding.id, only)),
    )
    const deals = yield* query(() =>
      db
        .selectDistinct({
          id: investment.holdingId,
          entityId: investment.dealId,
        })
        .from(investment)
        .where(
          and(
            isNotNull(investment.dealId),
            only === undefined ? undefined : eq(investment.holdingId, only),
          ),
        ),
    )
    const cited = [...companies, ...deals].flatMap((r) =>
      r.entityId === null ? [] : [{ id: r.id, entityId: r.entityId }],
    )
    const verdicts = yield* Effect.forEach(
      [...new Set(cited.map((c) => c.entityId))],
      (entityId) =>
        sensitivityFor(entityId).pipe(
          Effect.map((r) => ({
            entityId,
            sensitive: r.sensitivity === 'sensitive',
          })),
          Effect.mapError((cause) => new McpToolQueryFailed({ cause })),
        ),
      { concurrency: 4 },
    )
    const sensitive = new Set(
      verdicts.flatMap((v) => (v.sensitive ? [v.entityId] : [])),
    )
    return new Set(
      cited.flatMap((c) => (sensitive.has(c.entityId) ? [c.id] : [])),
    )
  },
)

/**
 * The book as `/portfolio` reads it — `loadPortfolio`, whose roll-up is
 * `portfolioRollup` — with sensitive holdings left out of the rows and the
 * total alike. Money is the loader's `Number()` parse, never a drizzle string.
 */
export const portfolioSummaryProgram = Effect.fn('portfolioSummaryProgram')(
  function* (input: {
    asOf?: string | undefined
  }): Effect.fn.Return<PortfolioSummary, McpToolQueryFailed> {
    const omit = yield* sensitiveHoldingsProgram()
    const book = yield* query(() => loadPortfolio(input.asOf, { omit }))
    const nameOf = new Map(book.holdings.map((h) => [h.id, h.companyName]))
    const origin = appOrigin()
    const { rollup } = book
    return {
      asOf: input.asOf ?? null,
      baseCurrency: book.baseCurrency,
      total: {
        currency: book.baseCurrency,
        invested: rollup.costBasis,
        value: rollup.unrealized,
        distributions: rollup.realized,
        tvpi: rollup.moic,
        dpi: rollup.costBasis > 0 ? rollup.realized / rollup.costBasis : null,
        irr: rollup.grossXirr,
        excludedForMissingRates: rollup.excludedForMissingRates.map((id) => ({
          holdingId: id,
          companyName: nameOf.get(id) ?? '',
        })),
      },
      holdings: book.holdings.map((h) => ({
        holdingId: h.id,
        url: recordUrl({ kind: 'holding', id: h.id }, origin),
        companyId: h.companyId,
        companyName: h.companyName,
        openedAt: h.openedAt,
        figures: h.metrics.ok ? figuresOf(h.metrics.metrics) : null,
        missingRates: h.metrics.ok ? [] : h.metrics.missingRates,
      })),
    }
  },
)

type LedgerRow = {
  date: string
  reversesId: string | null
  reversedAt: string | null
}

/**
 * The ledger as the pure libs read it at `asOf`: originals only, dated
 * on or before it, and a voided one only while its void is still ahead.
 */
const standingAt = <T extends LedgerRow>(
  rows: Array<T>,
  asOf: string | undefined,
): Array<T> =>
  liveAt(
    rows.filter(
      (r) => r.reversesId === null && (asOf === undefined || r.date <= asOf),
    ),
    asOf,
  )

export type HoldingDetailResult = {
  holdingId: string
  /** The holding's page in the app. */
  url: string | null
  companyId: string
  companyName: string
  openedAt: string
  asOf: string | null
  figures: HoldingFigures | null
  missingRates: Array<MissingRate>
  ownership: Ownership
  /** Each entry's `reversedAt` is set when a void written after `asOf` struck it. */
  investments: Array<{
    id: string
    date: string
    amount: number
    currency: string
    instrument: string
    shares: number | null
    cap: number | null
    discount: number | null
    vehicle: string | null
    dealId: string | null
    reversedAt: string | null
  }>
  marks: Array<{
    id: string
    date: string
    fairValue: number
    currency: string
    basis: string
    reversedAt: string | null
  }>
  distributions: Array<{
    id: string
    date: string
    amount: number
    currency: string
    kind: string
    sharesSold: number | null
    pricePerShare: number | null
    reversedAt: string | null
  }>
}

/**
 * One holding's ledger and figures through `loadHoldingDetail`, the tear
 * sheet's read. `holdingId` is the holding's id, or its company's exact name
 * as `resolveEntityRefProgram` reads one, companies only. A sensitive
 * holding refuses exactly as an unknown one does, so its existence does not
 * leak.
 */
export const holdingDetailProgram = Effect.fn('holdingDetailProgram')(
  function* (
    reader: Reader,
    input: {
      holdingId: string
      asOf?: string | undefined
    },
  ): Effect.fn.Return<
    HoldingDetailResult,
    McpToolRefused | McpToolQueryFailed
  > {
    const { asOf } = input
    const ref = input.holdingId.trim()
    const byId = UUID.test(ref)
    const companyId = byId
      ? null
      : yield* resolveEntityRefProgram(reader, ref, { kinds: ['company'] })
    const known = yield* query(() =>
      db
        .select({ id: holding.id })
        .from(holding)
        .where(
          companyId === null
            ? eq(holding.id, ref.toLowerCase())
            : eq(holding.companyId, companyId),
        ),
    )
    const holdingId = known.at(0)?.id
    const sensitive =
      holdingId === undefined
        ? new Set<string>()
        : yield* sensitiveHoldingsProgram(holdingId)
    if (holdingId === undefined || sensitive.has(holdingId))
      return yield* new McpToolRefused({
        message: byId
          ? `No holding ${ref} — portfolio_summary lists them`
          : `No holding in "${ref}" — portfolio_summary lists them`,
      })
    const d = yield* query(() => loadHoldingDetail(holdingId, asOf))
    return {
      holdingId: d.id,
      url: recordUrl({ kind: 'holding', id: d.id }),
      companyId: d.companyId,
      companyName: d.companyName,
      openedAt: d.openedAt,
      asOf: asOf ?? null,
      figures: d.metrics.ok ? figuresOf(d.metrics.metrics) : null,
      missingRates: d.metrics.ok ? [] : d.metrics.missingRates,
      ownership: d.ownership,
      investments: standingAt(d.investments, asOf).map((r) => ({
        id: r.id,
        date: r.date,
        amount: r.amount,
        currency: r.currency,
        instrument: r.instrument,
        shares: r.shares,
        cap: r.cap,
        discount: r.discount,
        vehicle: r.vehicle,
        dealId: r.dealId,
        reversedAt: r.reversedAt,
      })),
      marks: standingAt(d.marks, asOf).map((r) => ({
        id: r.id,
        date: r.date,
        fairValue: r.fairValue,
        currency: r.currency,
        basis: r.basis,
        reversedAt: r.reversedAt,
      })),
      distributions: standingAt(d.distributions, asOf).map((r) => ({
        id: r.id,
        date: r.date,
        amount: r.amount,
        currency: r.currency,
        kind: r.kind,
        sharesSold: r.sharesSold,
        pricePerShare: r.pricePerShare,
        reversedAt: r.reversedAt,
      })),
    }
  },
)
