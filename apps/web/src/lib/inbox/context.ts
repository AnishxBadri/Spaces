import { Effect, Schema } from 'effect'
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  attribute,
  entity,
  entityAlias,
  entitySpace,
  integration,
  link,
  objectDef,
} from '@spaces/db/schema'
import type { EntityValues } from '@spaces/db/schema/entities'
import { normalizeName } from '@spaces/sdk/identity'
import { normalizeIdentityValue } from '@spaces/core/writes/entities/resolve'
import { channelLabel } from '@spaces/core/writes/entities/provenance'
import { nonEmptyValueCount } from './keeper'
import { inboxRead } from './query'

/**
 * One side of an inbox pair, read off the record.
 *
 * Outside the server-fn modules because the suite drives `entityContext`
 * directly, and a plain export there keeps its imports alive in the client
 * bundle; the inbox server module re-exports only the type.
 */

/**
 * The slug each object declared as its `domain` identity key, for the
 * domain a record *says* it has when it holds no domain alias.
 *
 * The colliding side of an identity pair lost the claim, so it owns no
 * `entity_alias` row; without this the card's Domain row would read "—" for
 * the very record that caused the pair. The value is still in
 * `entity.values`, under whichever slug that object declared as its `domain`
 * identity key, resolved here because an object names its own attributes.
 *
 * Core pairs are untouched by construction: the system company/person
 * objects carry no attribute with `options.identityKey`, so no slug is found
 * for them and the card's alias lane is what renders.
 */
const identityDomainSlugs = Effect.fn('identityDomainSlugs')(function* (
  objectIds: ReadonlyArray<string>,
) {
  const slugs = new Map<string, string>()
  if (objectIds.length === 0) return slugs
  const rows = yield* inboxRead(() =>
    db
      .select({ objectId: attribute.objectId, slug: attribute.slug })
      .from(attribute)
      .where(
        and(
          inArray(attribute.objectId, [...objectIds]),
          eq(attribute.archived, false),
          sql`${attribute.options} ->> 'identityKey' = 'domain'`,
        ),
      )
      .orderBy(asc(attribute.createdAt), asc(attribute.id)),
  )
  // One identity key per kind per object is the norm; should two ever be
  // declared, the first declared answers.
  for (const r of rows)
    if (!slugs.has(r.objectId)) slugs.set(r.objectId, r.slug)
  return slugs
})

function identityDomainOf(slug: string | undefined, values: EntityValues) {
  if (slug === undefined) return null
  const raw = values[slug]
  if (typeof raw !== 'string' || raw.trim() === '') return null
  // Said in the same normal form the alias lane beside it is printed in,
  // so the two columns are comparable rather than merely both populated.
  return normalizeIdentityValue('domain', raw) ?? raw.trim()
}

/** `entityContext` was handed an id no record holds. */
export class InboxRecordNotFound extends Schema.TaggedError<InboxRecordNotFound>()(
  'InboxRecordNotFound',
  { message: Schema.String },
) {}

/** Ids per statement: far under Postgres's bind-parameter ceiling. */
const IDS_PER_READ = 5000

const groupBy = <T>(rows: ReadonlyArray<T>, key: (row: T) => string) => {
  const groups = new Map<string, Array<T>>()
  for (const row of rows) {
    const group = groups.get(key(row))
    if (group) group.push(row)
    else groups.set(key(row), [row])
  }
  return groups
}

/** Every side for up to `IDS_PER_READ` distinct ids: one statement per aspect. */
const readSides = Effect.fn('readSides')(function* (ids: Array<string>) {
  // The object row is left-joined, not looked up by kind: a custom record's
  // noun is its object's `singular`, and core rows carry an object row too
  // (`CORE_OBJECTS`), so one join answers for both. Research kinds — notes,
  // documents, terms — have no object row and answer null.
  //
  // Provenance is a pair, and half an answer on its own: "integration"
  // names no integration. The integration join resolves the ref to the
  // capability id the operator installed, worded by `channelLabel` exactly
  // as `provenanceOf` words it.
  const heads = yield* inboxRead(() =>
    db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        kind: entity.kind,
        createdAt: entity.createdAt,
        objectId: entity.objectId,
        values: entity.values,
        objectSlug: objectDef.slug,
        objectSingular: objectDef.singular,
        sourceClass: entity.sourceClass,
        sourceCapability: integration.capabilityId,
      })
      .from(entity)
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .leftJoin(integration, eq(integration.id, entity.sourceRef))
      .where(inArray(entity.id, ids)),
  )
  if (heads.length !== ids.length)
    return yield* new InboxRecordNotFound({ message: 'Record not found' })
  const aliases = groupBy(
    yield* inboxRead(() =>
      db
        .select({
          entityId: entityAlias.entityId,
          kind: entityAlias.kind,
          valueNorm: entityAlias.valueNorm,
        })
        .from(entityAlias)
        .where(inArray(entityAlias.entityId, ids))
        .orderBy(asc(entityAlias.createdAt), asc(entityAlias.id)),
    ),
    (a) => a.entityId,
  )
  const mentions = new Map(
    (yield* inboxRead(() =>
      db
        .select({ entityId: link.toEntityId, value: count() })
        .from(link)
        .where(
          and(inArray(link.toEntityId, ids), eq(link.relation, 'mentions')),
        )
        .groupBy(link.toEntityId),
    )).map((m) => [m.entityId, m.value]),
  )
  const spaces = groupBy(
    yield* inboxRead(() =>
      db
        .select({ entityId: entitySpace.entityId, name: entity.canonicalName })
        .from(entitySpace)
        .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
        .where(inArray(entitySpace.entityId, ids))
        .orderBy(asc(entitySpace.createdAt), asc(entitySpace.spaceId)),
    ),
    (s) => s.entityId,
  )
  const domainSlugs = yield* identityDomainSlugs([
    ...new Set(heads.flatMap((h) => (h.objectId === null ? [] : [h.objectId]))),
  ])
  return heads.map((head) => {
    // `objectId` and the values blob are read, not shipped: they answer the
    // identity-domain fallback and the value count below, and a whole
    // record's values on every side of every pair is payload for no reader.
    const { objectId, values, sourceClass, sourceCapability, ...card } = head
    const own = aliases.get(card.id) ?? []
    return {
      ...card,
      sourceClass,
      sourceCapability,
      label: channelLabel(sourceCapability, sourceClass),
      createdAt: card.createdAt.toISOString(),
      domains: own.filter((a) => a.kind === 'domain').map((a) => a.valueNorm),
      identityDomain: identityDomainOf(
        objectId === null ? undefined : domainSlugs.get(objectId),
        values,
      ),
      // "Other" is measured in the same normal form the aliases are written
      // in — `normalizeName`, not lowercase. Lowercasing leaves the legal
      // suffix on ("acme inc" vs the alias "acme"), so a record would list
      // its own current name as something it was also seen as. Renames write
      // a name alias, so every record has that row.
      otherNames: own
        .filter(
          (a) => a.kind === 'name' && a.valueNorm !== normalizeName(card.name),
        )
        .map((a) => a.valueNorm),
      mentionCount: mentions.get(card.id) ?? 0,
      // What `defaultKeeper` ranks first.
      valueCount: nonEmptyValueCount(values),
      spaces: (spaces.get(card.id) ?? []).map((s) => s.name),
    }
  })
})

/**
 * The sides of many inbox pairs at once, keyed by record id. The statements
 * issued do not grow with the pairs — one per aspect per `IDS_PER_READ`
 * distinct records — and a record in many pairs is read once. Fails with
 * `InboxRecordNotFound` when any id names no record.
 */
export const entityContextsProgram = Effect.fn('entityContextsProgram')(
  function* (ids: ReadonlyArray<string>) {
    const distinct = [...new Set(ids)]
    const chunks: Array<Array<string>> = []
    for (let i = 0; i < distinct.length; i += IDS_PER_READ)
      chunks.push(distinct.slice(i, i + IDS_PER_READ))
    const sides = yield* Effect.forEach(chunks, readSides)
    return new Map(sides.flat().map((side) => [side.id, side]))
  },
)

/** One side of an inbox pair, with everything its card compares. */
export const entityContextProgram = Effect.fn('entityContextProgram')(
  function* (id: string) {
    const side = (yield* entityContextsProgram([id])).get(id)
    if (!side)
      return yield* new InboxRecordNotFound({ message: 'Record not found' })
    return side
  },
)

/** `entityContextProgram` for a caller that is not Effect. */
export async function entityContext(id: string) {
  return Effect.runPromise(entityContextProgram(id))
}

/** One side of a pair: the record plus everything the card compares. */
export type InboxSide = Awaited<ReturnType<typeof entityContext>>
