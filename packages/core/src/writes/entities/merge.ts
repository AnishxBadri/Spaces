import { and, eq, getTableColumns, inArray, or, sql } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { ENTITY_REFS } from '@spaces/db/entity-refs'
import type { EntityRef } from '@spaces/db/entity-refs'
import {
  attribute,
  attributeEvent,
  chunk,
  duplicateCandidate,
  entity,
  entityAlias,
  interactionStat,
  link,
  mergeEvent,
} from '@spaces/db/schema'
import type {
  EntityValues,
  MergeSnapshotEntry,
} from '@spaces/db/schema/entities'
import type { Json } from '@spaces/db/json'
import { activity } from '@spaces/db/schema/activity'
import { identityForm } from '../../attributes/registry'
import { recomputeInteractionStats } from '../interactions/stats'
import { pinWinsOnMerge } from '../filings/write'
import type { CoreIdentityKey } from '../../attributes/registry'
import {
  distribution,
  holding,
  investment,
  mark,
} from '@spaces/db/schema/portfolio'

/**
 * Merge executor: repoint at write time, resolve nothing at read time. Loser survives as a redirect (merged_into_id); every moved or
 * dropped row lands in merge_event.snapshot so unmerge stays possible.
 *
 * Restricted to company | person | custom, and to pairs that are the same
 * kind *and* the same object — spaces and notes have structural children and
 * different semantics, and two custom records share a kind without sharing a
 * registry, so a Fund must never merge into a Vendor. Customs need no section
 * of their own: they have no side table, so the ENTITY_REFS loop below is the
 * whole job.
 */

/** Declared beside the column it lands in (`merge_event.snapshot`). */
type SnapshotEntry = MergeSnapshotEntry

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * The kinds this executor will take. Exported because the fuzzy sweep reads
 * it: a suggestion the Merge button would throw on is
 * worse than no suggestion, and the sweep must not re-derive the list.
 */
export const MERGEABLE: ReadonlySet<string> = new Set([
  'company',
  'person',
  'custom',
])

/**
 * The merge executor's value rewrites (fills, reference repoints) get an
 * attribute_event like any other write — actor `system`, door `merge` —
 * so the timeline never shows them as a teammate's edit. Inserted rows go
 * in the snapshot: the snapshot convention is the only unmerge contract.
 */
async function logMergeEvent(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  snapshot: Array<SnapshotEntry>,
  change: { entityId: string; attrSlug: string; from: Json; to: Json },
) {
  const [ev] = await tx
    .insert(attributeEvent)
    .values({
      entityId: change.entityId,
      attrSlug: change.attrSlug,
      from: change.from,
      to: change.to,
      actorType: 'system',
      actorId: null,
      source: 'merge',
    })
    .returning({ id: attributeEvent.id })
  snapshot.push({
    table: 'attribute_event',
    action: 'inserted',
    pk: { id: ev.id },
    old: {},
  })
}

/**
 * The winner's identity elements, then each of the loser's the winner does
 * not already hold — compared on the identity normal form, as the aliases are.
 */
function unionElements(
  key: CoreIdentityKey,
  winnerVal: Json | undefined,
  loserVal: Json,
): Json {
  const list = (v: Json | undefined): Array<string> =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  const out = list(winnerVal)
  const seen = new Set(out.map((v) => identityForm(key, v) ?? v))
  for (const v of list(loserVal)) {
    const norm = identityForm(key, v) ?? v
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push(v)
  }
  return out.length === 0 ? null : out
}

/** The ids a stored record-reference value names, in order. */
function referenceIds(v: Json | undefined): Array<string> {
  if (typeof v === 'string') return [v]
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string')
    : []
}

/**
 * The winner's record-reference value after the merge. A multi reference is
 * the winner's ids, then each of the loser's it does not hold; a single one
 * keeps the winner's id and takes the loser's only to fill a blank. Neither
 * side of the pair survives in it: the loser is gone, and a reference
 * between the two would become the winner naming itself.
 */
function mergeReference(
  multi: boolean,
  winnerVal: Json | undefined,
  loserVal: Json | undefined,
  pair: { winnerId: string; loserId: string },
): { next: Json; own: Array<string>; gained: Array<string> } {
  const own = referenceIds(winnerVal).filter((id) => id !== pair.loserId)
  const gained = referenceIds(loserVal).filter(
    (id) => id !== pair.winnerId && id !== pair.loserId && !own.includes(id),
  )
  if (multi) {
    const out = [...new Set([...own, ...gained])]
    return { next: out.length === 0 ? null : out, own, gained }
  }
  return { next: own.at(0) ?? gained.at(0) ?? null, own, gained }
}

/**
 * Custom merge sections implemented below, by the handler name the registry
 * declares. Checked at import so a registry entry naming a handler nobody
 * wrote fails the first test that loads this module.
 */
const CUSTOM_HANDLERS = new Set([
  'aliases',
  'redirect',
  'links',
  'holdings',
  'candidates',
  'chunks',
  'interaction_stats',
])
for (const ref of ENTITY_REFS) {
  if (ref.merge.kind === 'custom' && !CUSTOM_HANDLERS.has(ref.merge.handler))
    throw new Error(
      `ENTITY_REFS ${ref.key}: custom merge handler '${ref.merge.handler}' has no section in merge.ts`,
    )
}

/** TS property name for a column (snapshots use property names, not SQL). */
function propertyKey(table: PgTable, column: PgColumn): string {
  const hit = Object.entries(getTableColumns(table)).find(
    ([, c]) => c.name === column.name,
  )
  if (!hit) throw new Error(`column ${column.name} not on table`)
  return hit[0]
}

/**
 * The generic strategies. `repoint` is a plain update. `repoint-or-drop`
 * first checks whether the winner already holds the row's unique partner
 * (same space, same interaction, same task, same round) and drops the
 * loser's row instead of colliding. Composite primary keys are addressed by
 * their column values, so this works for id-less join tables too.
 */
async function repointGeneric(
  tx: Tx,
  ref: EntityRef,
  loserId: string,
  winnerId: string,
  snapshot: Array<SnapshotEntry>,
): Promise<void> {
  const cfg = getTableConfig(ref.table)
  const pkCols =
    cfg.primaryKeys[0]?.columns ?? cfg.columns.filter((c) => c.primary)
  const keyOf = (c: PgColumn) => propertyKey(ref.table, c)
  const colKey = keyOf(ref.column)
  const rows = await tx.select().from(ref.table).where(eq(ref.column, loserId))
  for (const row of rows) {
    const pk = Object.fromEntries(pkCols.map((c) => [keyOf(c), row[keyOf(c)]]))
    const rowWhere = and(...pkCols.map((c) => eq(c, row[keyOf(c)])))
    let collides = false
    if (ref.merge.kind === 'repoint-or-drop') {
      const partner = ref.merge.uniqueWith.map((c) => eq(c, row[keyOf(c)]))
      collides =
        (
          await tx
            .select({ one: sql`1` })
            .from(ref.table)
            .where(and(eq(ref.column, winnerId), ...partner))
            .limit(1)
        ).length > 0
    }
    if (collides) {
      snapshot.push({ table: cfg.name, action: 'dropped', pk, old: row })
      await tx.delete(ref.table).where(rowWhere)
    } else {
      snapshot.push({
        table: cfg.name,
        action: 'repointed',
        pk,
        old: { [colKey]: loserId },
      })
      await tx
        .update(ref.table)
        .set({ [colKey]: winnerId })
        .where(rowWhere)
    }
  }
}

/**
 * Every `repoint` and `repoint-or-drop` column in `ENTITY_REFS`, loser to
 * winner, each move or drop pushed onto `snapshot`. The generic half of
 * `mergeEntities`, which owns the kind gates; exported so a column whose
 * kind no merge reaches yet (a document's) is still proven by its test.
 */
export async function repointRegistryInTx(
  tx: Tx,
  loserId: string,
  winnerId: string,
  snapshot: Array<SnapshotEntry>,
): Promise<void> {
  // A loser's pin wins over the survivor's placement in the same space; the
  // repoint-or-drop below then drops the loser's row, not the pin's columns.
  for (const placed of await pinWinsOnMerge(tx, loserId, winnerId))
    snapshot.push({
      table: 'entity_space',
      action: 'field_filled',
      pk: { entityId: placed.entityId, spaceId: placed.spaceId },
      old: { ...placed },
    })
  for (const ref of ENTITY_REFS) {
    if (ref.merge.kind === 'repoint' || ref.merge.kind === 'repoint-or-drop')
      await repointGeneric(tx, ref, loserId, winnerId, snapshot)
  }
}

export async function mergeEntities(opts: {
  winnerId: string
  loserId: string
  mergedBy: string
  candidateId?: string
}): Promise<{ mergeEventId: string }> {
  const { winnerId, loserId, mergedBy } = opts
  if (winnerId === loserId)
    throw new Error('Cannot merge an entity into itself')

  return db.transaction(async (tx) => {
    // One merge at a time, across every pair. Two merges of different pairs
    // still share rows (a link from one loser to the other, a referrer whose
    // values name both) and each moves them from what it read, so running
    // them together loses a move or deadlocks. Merges are rare and a person
    // starts each one; the wait costs nothing that matters.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('entity merge'))`,
    )
    // Both rows are read under a row lock, lower id first, so a writer
    // still holding either one is waited out and the row re-read as it
    // committed: a side merged meanwhile is refused, never merged into. A
    // late writer that locks either side waits for this commit, then sees
    // the redirect.
    const locked = await tx
      .select({
        id: entity.id,
        kind: entity.kind,
        objectId: entity.objectId,
        mergedIntoId: entity.mergedIntoId,
      })
      .from(entity)
      .where(inArray(entity.id, [winnerId, loserId]))
      .orderBy(entity.id)
      .for('update')
    const winner = locked.find((r) => r.id === winnerId)
    const loser = locked.find((r) => r.id === loserId)
    if (!winner || !loser) throw new Error('Entity not found')
    if (winner.mergedIntoId || loser.mergedIntoId)
      throw new Error('One side is already merged')
    if (winner.kind !== loser.kind)
      throw new Error('Only same-kind entities can merge')
    if (!MERGEABLE.has(winner.kind))
      throw new Error(`Merging ${winner.kind} entities is not supported`)
    // Kind alone is not "same registry": every custom record is kind
    // `custom`, and the object separates a Fund from a Vendor. Checked after
    // the kind and MERGEABLE gates so those refusals keep their own wording.
    if (winner.objectId !== loser.objectId)
      throw new Error('Only records of the same object can merge')

    const snapshot: Array<SnapshotEntry> = []

    // --- aliases: move to winner; drop exact duplicates -------------------
    const winnerAliases = await tx
      .select()
      .from(entityAlias)
      .where(eq(entityAlias.entityId, winnerId))
    const winnerByKey = new Map<string, Array<(typeof winnerAliases)[number]>>()
    for (const w of winnerAliases) {
      const k = `${w.kind}:${w.valueNorm}`
      winnerByKey.set(k, [...(winnerByKey.get(k) ?? []), w])
    }
    const loserAliases = await tx
      .select()
      .from(entityAlias)
      .where(eq(entityAlias.entityId, loserId))
    for (const a of loserAliases) {
      const same = winnerByKey.get(`${a.kind}:${a.valueNorm}`) ?? []
      // A claim outranks the survivor's history row for the same element:
      // dropping the claim instead would leave the element held by nobody.
      const claimOverHistory =
        a.isIdentity && same.length > 0 && same.every((w) => !w.isIdentity)
      if (claimOverHistory) {
        for (const w of same) {
          snapshot.push({
            table: 'entity_alias',
            action: 'dropped',
            pk: { id: w.id },
            old: w,
          })
          await tx.delete(entityAlias).where(eq(entityAlias.id, w.id))
        }
      }
      if (same.length > 0 && !claimOverHistory) {
        snapshot.push({
          table: 'entity_alias',
          action: 'dropped',
          pk: { id: a.id },
          old: a,
        })
        await tx.delete(entityAlias).where(eq(entityAlias.id, a.id))
      } else {
        snapshot.push({
          table: 'entity_alias',
          action: 'repointed',
          pk: { id: a.id },
          // The provenance pair travels in the snapshot with the pointer:
          // the move overwrites both columns, and `source_ref` has to be
          // cleared explicitly or the row would claim `merge` while still
          // naming an integration — which the check constraint refuses.
          old: {
            entityId: loserId,
            sourceClass: a.sourceClass,
            sourceRef: a.sourceRef,
          },
        })
        await tx
          .update(entityAlias)
          .set({ entityId: winnerId, sourceClass: 'merge', sourceRef: null })
          .where(eq(entityAlias.id, a.id))
      }
    }

    // --- links: repoint both directions; unique(from,to,relation,attr) ----
    const loserLinks = await tx
      .select()
      .from(link)
      .where(or(eq(link.fromEntityId, loserId), eq(link.toEntityId, loserId)))
    // Record-reference attributes pointing AT the loser: after repointing
    // the links, the referrers' values jsonb must be rewritten too.
    const inboundRefs = loserLinks.filter(
      (l) => l.relation === 'references' && l.toEntityId === loserId,
    )
    for (const l of loserLinks) {
      const newFrom = l.fromEntityId === loserId ? winnerId : l.fromEntityId
      const newTo = l.toEntityId === loserId ? winnerId : l.toEntityId
      snapshot.push({
        table: 'link',
        action: 'repointed',
        pk: { id: l.id },
        old: { fromEntityId: l.fromEntityId, toEntityId: l.toEntityId },
      })
      await tx.delete(link).where(eq(link.id, l.id))
      if (newFrom !== newTo) {
        await tx
          .insert(link)
          .values({ ...l, fromEntityId: newFrom, toEntityId: newTo })
          .onConflictDoNothing()
      }
    }

    // --- every generic edge column: one loop over the registry ------------
    await repointRegistryInTx(tx, loserId, winnerId, snapshot)

    // --- interaction stats: the loser's rows go; the winner's rebuild ----
    // Derived rows, so nothing moves: once the interaction edges above have
    // repointed, the winner's first/last/next are recomputed from both
    // histories. The snapshot keeps every row as it was before.
    {
      const before = await tx
        .select()
        .from(interactionStat)
        .where(inArray(interactionStat.entityId, [loserId, winnerId]))
      for (const r of before.filter((s) => s.entityId === loserId))
        snapshot.push({
          table: 'interaction_stat',
          action: 'dropped',
          pk: { entityId: loserId, kind: r.kind },
          old: r,
        })
      await tx
        .delete(interactionStat)
        .where(eq(interactionStat.entityId, loserId))
      await recomputeInteractionStats(tx, [winnerId])
      const after = await tx
        .select({ kind: interactionStat.kind })
        .from(interactionStat)
        .where(eq(interactionStat.entityId, winnerId))
      const kinds = new Set([
        ...before.filter((r) => r.entityId === winnerId).map((r) => r.kind),
        ...after.map((r) => r.kind),
      ])
      for (const kind of kinds) {
        const was = before.find(
          (r) => r.entityId === winnerId && r.kind === kind,
        )
        snapshot.push({
          table: 'interaction_stat',
          action: 'recomputed',
          pk: { entityId: winnerId, kind },
          old: was ?? {},
        })
      }
    }

    // --- chunks: follow the record; the winner's source wins -------------
    // Per source (source_kind, source_key), the values rule below said
    // ahead of it: a source the winner already has chunks for is the
    // winner's value, which the merge keeps, so the loser's chunks of it are
    // dropped rather than colliding on (entity_id, source_kind, source_key,
    // idx); any other source moves whole, because its value is the gap the
    // loser fills. A dropped chunk is derived text — re-embedding the value
    // it was cut from rebuilds it — so the snapshot keeps the row without
    // its vector.
    {
      const winnerSources = new Set(
        (
          await tx
            .selectDistinct({
              sourceKind: chunk.sourceKind,
              sourceKey: chunk.sourceKey,
            })
            .from(chunk)
            .where(eq(chunk.entityId, winnerId))
        ).map((c) => `${c.sourceKind}\u0000${c.sourceKey}`),
      )
      const loserChunks = await tx
        .select({
          id: chunk.id,
          sourceKind: chunk.sourceKind,
          sourceKey: chunk.sourceKey,
          idx: chunk.idx,
          text: chunk.text,
          page: chunk.page,
          embeddingModel: chunk.embeddingModel,
        })
        .from(chunk)
        .where(eq(chunk.entityId, loserId))
      for (const c of loserChunks) {
        if (winnerSources.has(`${c.sourceKind}\u0000${c.sourceKey}`)) {
          snapshot.push({
            table: 'chunk',
            action: 'dropped',
            pk: { id: c.id },
            old: { ...c, entityId: loserId },
          })
          await tx.delete(chunk).where(eq(chunk.id, c.id))
        } else {
          snapshot.push({
            table: 'chunk',
            action: 'repointed',
            pk: { id: c.id },
            old: { entityId: loserId },
          })
          await tx
            .update(chunk)
            .set({ entityId: winnerId })
            .where(eq(chunk.id, c.id))
        }
      }
    }

    // --- attribute values: winner keeps, loser fills the gaps -------------
    // A multi-valued identity attribute (a person's emails, a company's
    // domains) is the exception: the loser's aliases moved above, so its
    // elements join the winner's and the value keeps matching the index.
    // A stored record reference is decided here alone, and the winner's
    // `references` links are then made to match it, so the moved links can
    // never say more than the value does.
    const unioned = new Map<string, CoreIdentityKey>()
    const singles = new Map<string, CoreIdentityKey>()
    const references = new Map<string, boolean>()
    if (winner.objectId !== null) {
      const defs = await tx
        .select({
          slug: attribute.slug,
          type: attribute.type,
          options: attribute.options,
        })
        .from(attribute)
        .where(eq(attribute.objectId, winner.objectId))
      for (const d of defs) {
        if (d.options.identityKey && d.options.multi)
          unioned.set(d.slug, d.options.identityKey)
        else if (d.options.identityKey)
          singles.set(d.slug, d.options.identityKey)
        if (d.type === 'record_reference' && d.options.derived !== true)
          references.set(d.slug, d.options.multi === true)
      }
    }
    {
      const w = (
        await tx
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, winnerId))
      ).at(0)
      const l = (
        await tx
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, loserId))
      ).at(0)
      const wv: EntityValues = w?.values ?? {}
      const lv: EntityValues = l?.values ?? {}
      const fill: EntityValues = {}
      for (const [key, multi] of references) {
        const winnerVal = wv[key]
        const loserVal = lv[key]
        const { next, own, gained } = mergeReference(
          multi,
          winnerVal,
          loserVal,
          { winnerId, loserId },
        )
        const kept = referenceIds(next)
        const had = referenceIds(winnerVal)
        if (
          kept.length === had.length &&
          kept.every((id, i) => id === had[i])
        ) {
          if (gained.length > 0)
            snapshot.push({
              table: 'entity.values',
              action: 'field_conflict',
              pk: { entityId: winnerId },
              old: { field: key, winnerKept: winnerVal, loserHad: loserVal },
            })
          continue
        }
        fill[key] = next
        snapshot.push(
          own.length === 0
            ? {
                table: 'entity.values',
                action: 'field_filled',
                pk: { entityId: winnerId },
                old: {
                  field: key,
                  winnerHad: winnerVal ?? null,
                  filledWith: next,
                },
              }
            : {
                table: 'entity.values',
                action: 'field_unioned',
                pk: { entityId: winnerId },
                old: {
                  field: key,
                  winnerHad: winnerVal ?? null,
                  loserHad: loserVal ?? null,
                },
              },
        )
      }
      for (const [key, loserVal] of Object.entries(lv)) {
        if (loserVal == null || references.has(key)) continue
        const winnerVal = wv[key]
        const identityKey = unioned.get(key)
        if (identityKey !== undefined) {
          const union = unionElements(identityKey, winnerVal, loserVal)
          if (JSON.stringify(union) === JSON.stringify(winnerVal ?? null))
            continue
          fill[key] = union
          snapshot.push({
            table: 'entity.values',
            action: 'field_unioned',
            pk: { entityId: winnerId },
            old: {
              field: key,
              winnerHad: winnerVal ?? null,
              loserHad: loserVal,
            },
          })
        } else if (
          winnerVal == null ||
          (Array.isArray(winnerVal) && winnerVal.length === 0)
        ) {
          fill[key] = loserVal
          snapshot.push({
            table: 'entity.values',
            action: 'field_filled',
            pk: { entityId: winnerId },
            old: {
              field: key,
              winnerHad: winnerVal ?? null,
              filledWith: loserVal,
            },
          })
        } else if (JSON.stringify(winnerVal) !== JSON.stringify(loserVal)) {
          snapshot.push({
            table: 'entity.values',
            action: 'field_conflict',
            pk: { entityId: winnerId },
            old: { field: key, winnerKept: winnerVal, loserHad: loserVal },
          })
        }
      }
      if (Object.keys(fill).length > 0) {
        await tx
          .update(entity)
          .set({ values: { ...wv, ...fill } })
          .where(eq(entity.id, winnerId))
        // History stays honest: a fill is a value change nobody asserted,
        // logged as the system's, through the merge door (typed actor).
        // Snapshotted so unmerge can drop the rows again.
        for (const [key, filledWith] of Object.entries(fill)) {
          await logMergeEvent(tx, snapshot, {
            entityId: winnerId,
            attrSlug: key,
            from: wv[key] ?? null,
            to: filledWith,
          })
        }
      }
      // A single-valued identity attribute keeps one element, so a claim
      // the loser's moved alias makes for an element the survivor does not
      // show stays as history with its claim given up: the value and the
      // claims must agree, or the key is held by a record that shows nothing.
      for (const [key, identityKey] of singles) {
        const kept = key in fill ? fill[key] : wv[key]
        const keptNorm =
          typeof kept === 'string' ? identityForm(identityKey, kept) : null
        const claims = await tx
          .select()
          .from(entityAlias)
          .where(
            and(
              eq(entityAlias.entityId, winnerId),
              eq(entityAlias.kind, identityKey),
              eq(entityAlias.isIdentity, true),
              inArray(
                entityAlias.id,
                loserAliases.map((x) => x.id),
              ),
            ),
          )
        for (const c of claims) {
          if (c.valueNorm === keptNorm) continue
          snapshot.push({
            table: 'entity_alias',
            action: 'repointed',
            pk: { id: c.id },
            old: { isIdentity: true },
          })
          await tx
            .update(entityAlias)
            .set({ isIdentity: false })
            .where(eq(entityAlias.id, c.id))
        }
      }
      // The links section moved the loser's references wholesale; any the
      // value above did not keep (a single reference the winner already
      // holds, a reference to either side of the pair) go now. Every kept id
      // already has its link: the winner's own, or the loser's moved one.
      for (const key of references.keys()) {
        const keep = new Set(referenceIds(key in fill ? fill[key] : wv[key]))
        const extra = await tx
          .select()
          .from(link)
          .where(
            and(
              eq(link.fromEntityId, winnerId),
              eq(link.relation, 'references'),
              eq(link.attrSlug, key),
            ),
          )
        for (const edge of extra) {
          if (keep.has(edge.toEntityId)) continue
          snapshot.push({
            table: 'link',
            action: 'dropped',
            pk: { id: edge.id },
            old: edge,
          })
          await tx.delete(link).where(eq(link.id, edge.id))
        }
      }
    }

    // --- referrers' record-reference values: loser id → winner id ---------
    for (const ref of inboundRefs) {
      // The winner naming the loser was settled with its own values above.
      if (ref.fromEntityId === winnerId && references.has(ref.attrSlug))
        continue
      const referrer = (
        await tx
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, ref.fromEntityId))
      ).at(0)
      if (!referrer) continue
      const vals: EntityValues = { ...referrer.values }
      const cur = vals[ref.attrSlug] ?? null
      let nextVal: Json = cur
      if (cur === loserId) nextVal = winnerId
      else if (Array.isArray(cur)) {
        nextVal = [...new Set(cur.map((v) => (v === loserId ? winnerId : v)))]
      }
      if (JSON.stringify(nextVal) !== JSON.stringify(cur)) {
        snapshot.push({
          table: 'entity.values',
          action: 'repointed',
          pk: { entityId: ref.fromEntityId },
          old: { field: ref.attrSlug, was: cur },
        })
        vals[ref.attrSlug] = nextVal
        await tx
          .update(entity)
          .set({ values: vals })
          .where(eq(entity.id, ref.fromEntityId))
        await logMergeEvent(tx, snapshot, {
          entityId: ref.fromEntityId,
          attrSlug: ref.attrSlug,
          from: cur ?? null,
          to: nextVal,
        })
      }
    }

    // --- portfolio: holdings collapse onto the winner ---------------------
    // One holding per company is doctrine; when both sides hold, the
    // loser's events move onto the winner's holding and the loser holding
    // row is dropped — cross-entity follow-ons land on one holding.
    const loserHolding = (
      await tx
        .select({ id: holding.id })
        .from(holding)
        .where(eq(holding.companyId, loserId))
    ).at(0)
    if (loserHolding) {
      const winnerHolding = (
        await tx
          .select({ id: holding.id })
          .from(holding)
          .where(eq(holding.companyId, winnerId))
      ).at(0)
      if (winnerHolding) {
        for (const [tbl, name] of [
          [investment, 'investment'],
          [mark, 'mark'],
          [distribution, 'distribution'],
        ] as const) {
          for (const row of await tx
            .select({ id: tbl.id })
            .from(tbl)
            .where(eq(tbl.holdingId, loserHolding.id))) {
            snapshot.push({
              table: name,
              action: 'repointed',
              pk: { id: row.id },
              old: { holdingId: loserHolding.id },
            })
          }
          await tx
            .update(tbl)
            .set({ holdingId: winnerHolding.id })
            .where(eq(tbl.holdingId, loserHolding.id))
        }
        snapshot.push({
          table: 'holding',
          action: 'dropped',
          pk: { id: loserHolding.id },
          old: { companyId: loserId },
        })
        await tx.delete(holding).where(eq(holding.id, loserHolding.id))
      } else {
        snapshot.push({
          table: 'holding',
          action: 'repointed',
          pk: { id: loserHolding.id },
          old: { companyId: loserId },
        })
        await tx
          .update(holding)
          .set({ companyId: winnerId })
          .where(eq(holding.id, loserHolding.id))
      }
    }

    // --- candidates touching the loser follow it to the winner ------------
    // An open pair and a dismissed one move alike, each keeping its status:
    // a dismissal is an answer about the records, and left on the loser it
    // would let the next proposer ask the same question of the winner. A
    // `merged` pair is history and keeps the ids it decided.
    const closeAsMerged = async (c: typeof duplicateCandidate.$inferSelect) => {
      snapshot.push({
        table: 'duplicate_candidate',
        action: 'repointed',
        pk: { id: c.id },
        old: {
          status: c.status,
          resolvedBy: c.resolvedBy,
          resolvedAt: c.resolvedAt,
        },
      })
      await tx
        .update(duplicateCandidate)
        .set({ status: 'merged', resolvedBy: mergedBy, resolvedAt: new Date() })
        .where(eq(duplicateCandidate.id, c.id))
    }
    const loserCandidates = await tx
      .select()
      .from(duplicateCandidate)
      .where(
        and(
          or(
            eq(duplicateCandidate.entityA, loserId),
            eq(duplicateCandidate.entityB, loserId),
          ),
          inArray(duplicateCandidate.status, ['open', 'dismissed']),
        ),
      )
      // Each row moves as read: a dismiss racing the merge lands before
      // this read or waits for the commit, never on a row about to be
      // re-inserted from a stale copy.
      .for('update')
    for (const c of loserCandidates) {
      if (opts.candidateId && c.id === opts.candidateId) continue
      const otherId = c.entityA === loserId ? c.entityB : c.entityA
      // The pair being merged, decided otherwise once: the merge is the
      // later answer, and moving it would make the winner its own duplicate.
      if (otherId === winnerId && c.status === 'dismissed') {
        await closeAsMerged(c)
        continue
      }
      snapshot.push({
        table: 'duplicate_candidate',
        action: 'dropped',
        pk: { id: c.id },
        old: c,
      })
      await tx.delete(duplicateCandidate).where(eq(duplicateCandidate.id, c.id))
      if (otherId === winnerId) continue
      const [a, b] =
        otherId < winnerId ? [otherId, winnerId] : [winnerId, otherId]
      const pair = and(
        eq(duplicateCandidate.entityA, a),
        eq(duplicateCandidate.entityB, b),
      )
      // "Not a duplicate" is the stronger answer, already given: it replaces
      // an open question on the winner's pair.
      if (c.status === 'dismissed') {
        const replaced = await tx
          .delete(duplicateCandidate)
          .where(and(pair, eq(duplicateCandidate.status, 'open')))
          .returning()
        for (const r of replaced)
          snapshot.push({
            table: 'duplicate_candidate',
            action: 'dropped',
            pk: { id: r.id },
            old: r,
          })
      }
      const moved = await tx
        .insert(duplicateCandidate)
        .values({
          entityA: a,
          entityB: b,
          score: c.score,
          reason: c.reason,
          status: c.status,
          resolvedBy: c.resolvedBy,
          resolvedAt: c.resolvedAt,
        })
        .onConflictDoNothing()
        .returning({ id: duplicateCandidate.id })
      for (const r of moved)
        snapshot.push({
          table: 'duplicate_candidate',
          action: 'inserted',
          pk: { id: r.id },
          old: {},
        })
    }

    // --- the candidate that triggered this merge --------------------------
    if (opts.candidateId) {
      const trigger = (
        await tx
          .select()
          .from(duplicateCandidate)
          .where(eq(duplicateCandidate.id, opts.candidateId))
      ).at(0)
      if (trigger) await closeAsMerged(trigger)
    }

    // --- redirect + chain flatten ----------------------------------------
    await tx
      .update(entity)
      .set({ mergedIntoId: winnerId })
      .where(eq(entity.id, loserId))
    await tx
      .update(entity)
      .set({ mergedIntoId: winnerId })
      .where(eq(entity.mergedIntoId, loserId))

    const [event] = await tx
      .insert(mergeEvent)
      .values({
        winnerId,
        loserId,
        mergedBy,
        snapshot,
      })
      .returning({ id: mergeEvent.id })

    await tx.insert(activity).values({
      actorId: mergedBy,
      verb: 'entity.merged',
      subjectEntityId: winnerId,
      objectEntityId: loserId,
      meta: { mergeEventId: event.id },
    })

    return { mergeEventId: event.id }
  })
}
