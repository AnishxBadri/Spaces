import { Effect } from 'effect'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { attribute, entity } from '@spaces/db/schema'
import type { Json } from '@spaces/db/json'
import { isDerived } from '@spaces/core/attributes/relationship'
import { toObjectKind } from '@spaces/core/attributes/registry'
import type { AttributeDef } from '@spaces/core/attributes/registry'
import { objectIdForKindAsync } from '@spaces/core/writes/attributes/objects'
import {
  AttributeValidationError,
  EntityNotFound,
  PairedAttributeLocked,
  ValuesWriteFailed,
  setValuesInTx,
} from '@spaces/core/writes/attributes/values'
import type {
  Actor,
  SetValuesResult,
  Tx,
} from '@spaces/core/writes/attributes/values'
import { relationNext } from './relation-tabs'

/** One record joining or leaving one half of a relationship on `recordId`. */
export type RelationChange = {
  recordId: string
  slug: string
  /** The record on the far side. */
  otherId: string
  action: 'link' | 'unlink'
  actor: Actor
}

const invalid = (slug: string, detail: string) =>
  new AttributeValidationError({ slug, message: `${slug}: ${detail}` })

/** A stored reference value as ids; anything else reads as none. */
function heldIds(value: Json | undefined): Array<string> {
  if (typeof value === 'string') return [value]
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string')
    : []
}

/** Whether a value written in place of `held` would change it. */
function changes(
  held: ReadonlyArray<string>,
  next: string | Array<string> | null,
): boolean {
  const want = next === null ? [] : Array.isArray(next) ? next : [next]
  return !(want.length === held.length && want.every((id) => held.includes(id)))
}

/** The registry key of a record, as `setValuesInTx` resolves it. */
async function objectOf(tx: Tx, entityId: string): Promise<string> {
  const head = (
    await tx
      .select({ kind: entity.kind, objectId: entity.objectId })
      .from(entity)
      .where(eq(entity.id, entityId))
  ).at(0)
  if (!head) throw new EntityNotFound({ entityId, message: 'Record not found' })
  if (head.objectId !== null) return head.objectId
  const core = toObjectKind(head.kind)
  if (core === null)
    throw new EntityNotFound({
      entityId,
      message: `No attribute registry for kind ${head.kind}`,
    })
  return objectIdForKindAsync(core)
}

/**
 * An object's live attributes, derived halves included, FOR SHARE: taken
 * before any record row, the order `setValuesInTx` and a widening lock in.
 */
function shareRegistry(tx: Tx, objectId: string): Promise<Array<AttributeDef>> {
  return tx
    .select()
    .from(attribute)
    .where(and(eq(attribute.objectId, objectId), eq(attribute.archived, false)))
    .orderBy(asc(attribute.sortOrder), asc(attribute.createdAt))
    .for('share')
}

/** The owner record's stored value for `slug`, its row locked until commit. */
async function lockHeld(
  tx: Tx,
  entityId: string,
  slug: string,
): Promise<Array<string>> {
  const row = (
    await tx
      .select({ values: entity.values })
      .from(entity)
      .where(eq(entity.id, entityId))
      .for('update')
  ).at(0)
  if (!row) throw new EntityNotFound({ entityId, message: 'Record not found' })
  return heldIds(row.values[slug])
}

/**
 * One link put on or taken off, decided from the stored value inside the
 * write: the owner's row is locked, read, and written through
 * `setValuesInTx`, so two links racing on one owner land in turn rather
 * than the second erasing the first. Null when the value already said so
 * and nothing was written.
 * - A stored half locks and writes `recordId`.
 * - A derived half writes its owner, the far record: joining a company's
 *   Team puts the company on that person's `companies`. A single derived
 *   half that gains a record goes through the inverse write instead, which
 *   also takes it off whoever held it.
 * - Unlinking a single half that holds another record changes nothing.
 */
export async function setRelationInTx(
  tx: Tx,
  change: RelationChange,
): Promise<SetValuesResult | null> {
  const { recordId, slug, otherId, action, actor } = change
  const registry = await shareRegistry(tx, await objectOf(tx, recordId))
  const def = registry.find((d) => d.slug === slug)
  if (!def || def.type !== 'record_reference')
    throw invalid(slug, 'Not a relationship on this record')

  if (!isDerived(def)) {
    const held = await lockHeld(tx, recordId, slug)
    const next = relationNext(held, otherId, action, def.options.multi === true)
    if (!changes(held, next)) return null
    return setValuesInTx(tx, {
      entityId: recordId,
      patch: { [slug]: Array.isArray(next) && next.length === 0 ? null : next },
      actor,
    })
  }

  if (action === 'link' && def.options.multi !== true)
    return setValuesInTx(tx, {
      entityId: recordId,
      patch: { [slug]: otherId },
      actor,
    })

  const pairId = def.options.inverseOf
  const owner =
    pairId === undefined
      ? undefined
      : (await tx.select().from(attribute).where(eq(attribute.id, pairId))).at(
          0,
        )
  if (!owner) throw invalid(slug, 'Its relationship has no owner')
  if (owner.archived)
    throw new PairedAttributeLocked({
      slug,
      pair: owner.id,
      message: `${slug}: its pair ${owner.name} is archived — the relationship stores nothing new`,
    })
  const ownerObject = await objectOf(tx, otherId)
  if (ownerObject !== owner.objectId)
    throw invalid(slug, 'That record cannot join this relationship')
  await shareRegistry(tx, ownerObject)
  const held = await lockHeld(tx, otherId, owner.slug)
  const next = relationNext(
    held,
    recordId,
    action,
    owner.options.multi === true,
  )
  if (!changes(held, next)) return null
  return setValuesInTx(tx, {
    entityId: otherId,
    patch: {
      [owner.slug]: Array.isArray(next) && next.length === 0 ? null : next,
    },
    actor,
  })
}

/** `setRelationInTx` in a transaction of its own. */
export const setRelationProgram = Effect.fn('setRelationProgram')(function* (
  change: RelationChange,
): Effect.fn.Return<
  SetValuesResult | null,
  | AttributeValidationError
  | EntityNotFound
  | PairedAttributeLocked
  | ValuesWriteFailed
> {
  return yield* Effect.tryPromise({
    try: () => db.transaction((tx) => setRelationInTx(tx, change)),
    catch: (cause) =>
      cause instanceof AttributeValidationError ||
      cause instanceof EntityNotFound ||
      cause instanceof PairedAttributeLocked
        ? cause
        : new ValuesWriteFailed({ cause }),
  })
})
