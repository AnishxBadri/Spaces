import { Schema } from 'effect'
import { and, eq, sql } from 'drizzle-orm'
import type { db } from '@spaces/db'
import { entity, entitySpace, space, suggestion } from '@spaces/db/schema'
import type { PlacementReason, placementStrength } from '@spaces/db/schema'
import type { DomainEvent } from '@spaces/sdk'
import { readSpaceTagPayload } from '../../ai/space-tag'
import { rejectionStands } from '../../standing/rejection'
import { raiseSensitivity } from '../ai/stamp-sensitivity'
import { filed } from '../events/dispatch'
import { recordEvent } from '../events/record'
import { criteriaHistoryOn } from '../standing/read'

/**
 * The only code that inserts, updates or deletes `entity_space` (a fence
 * test holds it). It knows a person's filing from the app's:
 * - A **pin** is a filing a person made or confirmed: `source: 'manual'`,
 *   `created_by` the person. The app never updates or deletes one.
 * - An **app row** is a placement: `source: 'ai'` and no `created_by`. A row
 *   from before placements with `source: 'ai'` and a person in `created_by`
 *   was a person accepting a suggestion, so it is a pin too.
 * - A new filing raises the record's chunks to `sensitive` and writes its
 *   `filed` event to the outbox, both in the caller's transaction, and hands
 *   the event back; the caller drains the outbox after the commit. A
 *   removal leaves the lowering to its caller, after the commit.
 * - A person's filing and unfiling, a placement and its removal, `Keep`,
 *   `Wrong` and a move take the (record, space) pair's advisory lock first,
 *   so a placement and a `Wrong` of the same pair never interleave. An
 *   example mark locks the space row instead (its limit is per space), and
 *   `pinWinsOnMerge` locks the rows it changes, under the merge's own lock.
 * Merge and delete reach the table through `ENTITY_REFS`, not through here:
 * they rewrite or drop every reference to one entity, whatever its table.
 * Before a merge repoints, `pinWinsOnMerge` lets a loser's pin win over the
 * survivor's placement in the same space.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type PlacementStrength = (typeof placementStrength.enumValues)[number]

/** The most examples one space marks. */
export const EXAMPLES_PER_SPACE = 5

/** No filing of that record in that space. */
export class FilingNotFound extends Schema.TaggedError<FilingNotFound>()(
  'FilingNotFound',
  { entityId: Schema.String, spaceId: Schema.String },
) {
  override message = 'That filing no longer exists'
}

/** `Wrong` on a pin: a person's filing comes out by hand, not as the app's mistake. */
export class FilingPinned extends Schema.TaggedError<FilingPinned>()(
  'FilingPinned',
  { entityId: Schema.String, spaceId: Schema.String },
) {
  override message = 'A person filed this; remove it from the space instead'
}

/** An example must be a pinned company. */
export class ExampleRefused extends Schema.TaggedError<ExampleRefused>()(
  'ExampleRefused',
  { reason: Schema.Literals(['not_pinned', 'not_company']) },
) {
  override message: string =
    this.reason === 'not_pinned'
      ? 'Keep this filing before marking it an example'
      : 'Only a company can be an example'
}

/** The space already marks its five examples. */
export class ExampleLimitReached extends Schema.TaggedError<ExampleLimitReached>()(
  'ExampleLimitReached',
  { spaceId: Schema.String },
) {
  override message = `A space marks ${EXAMPLES_PER_SPACE} examples at most`
}

/** The filing changes these writers refuse in a sentence. */
export type FilingRefusal =
  FilingNotFound | FilingPinned | ExampleRefused | ExampleLimitReached

/** Whether `cause` is one of this writer's refusals, for a caller's catch. */
export const isFilingRefusal = (cause: unknown): cause is FilingRefusal =>
  cause instanceof FilingNotFound ||
  cause instanceof FilingPinned ||
  cause instanceof ExampleRefused ||
  cause instanceof ExampleLimitReached

/** The app's own rows, in SQL: what an app write may touch. */
const appRow = sql`${entitySpace.source} = 'ai' and ${entitySpace.createdBy} is null`

const at = (entityId: string, spaceId: string) =>
  and(eq(entitySpace.entityId, entityId), eq(entitySpace.spaceId, spaceId))

/** Whether a filing row is the app's, by the rule `appRow` spells in SQL. */
export const isAppRow = (row: {
  source: string
  createdBy: string | null
}): boolean => row.source === 'ai' && row.createdBy === null

/**
 * Hold the lock on one record's filing in one space until `tx` ends. Taken
 * before any read the write depends on, so the read sees what an earlier
 * holder committed.
 */
async function lockPair(
  tx: Tx,
  entityId: string,
  spaceId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`entity_space:${entityId}:${spaceId}`}, 0))`,
  )
}

/** A new filing's sensitivity raise, and its `filed` written to the outbox. */
async function afterInsert(
  tx: Tx,
  entityId: string,
  spaceId: string,
  autoEnrich?: false,
): Promise<DomainEvent | null> {
  await raiseSensitivity(tx, { kind: 'filed', entityId, spaceId })
  const kind = (
    await tx
      .select({ kind: entity.kind })
      .from(entity)
      .where(eq(entity.id, entityId))
  ).at(0)?.kind
  const event = kind === undefined ? null : filed(entityId, kind, spaceId)
  await recordEvent(
    tx,
    event,
    autoEnrich === false ? { autoEnrich } : undefined,
  )
  return event
}

// ---------- a person's filing ----------

export type PersonFiling = {
  entityId: string
  spaceId: string
  /** The person; null only for a filing no person made (a synced document). */
  createdBy: string | null
  /** The model's confidence, kept when a person accepts a proposed space. */
  confidence?: number | null
  /** False: the `filed` starts no auto-enrich (an import's filings). */
  autoEnrich?: false
}

/**
 * What a person's filing did: `new` filed it, `pinned` turned the app's row
 * into the person's pin, `held` found it already pinned and wrote nothing.
 */
export type PersonFiled = {
  readonly outcome: 'new' | 'pinned' | 'held'
  /** The `filed` written to the outbox; only a new filing writes one. */
  readonly emit: DomainEvent | null
}

/**
 * A person files a record in a space, or confirms the app's placement there
 * by filing it again: either way the row is their pin. An app row keeps its
 * strength and reason, and its day moves to now.
 */
export async function fileByPerson(
  tx: Tx,
  f: PersonFiling,
): Promise<PersonFiled> {
  await lockPair(tx, f.entityId, f.spaceId)
  const rows = await tx
    .insert(entitySpace)
    .values({
      entityId: f.entityId,
      spaceId: f.spaceId,
      source: 'manual',
      confidence: f.confidence ?? null,
      createdBy: f.createdBy,
    })
    .onConflictDoUpdate({
      target: [entitySpace.entityId, entitySpace.spaceId],
      set: {
        source: 'manual',
        createdBy: f.createdBy,
        placedAt: sql`now()`,
      },
      setWhere: appRow,
    })
    // `xmax` is 0 on a row this statement inserted, and set on one it updated.
    .returning({ inserted: sql<boolean>`(xmax = 0)` })
  const row = rows.at(0)
  if (row === undefined) return { outcome: 'held', emit: null }
  if (!row.inserted) return { outcome: 'pinned', emit: null }
  return {
    outcome: 'new',
    emit: await afterInsert(tx, f.entityId, f.spaceId, f.autoEnrich),
  }
}

/**
 * A person takes a record out of a space, pin or placement alike. Whether
 * a row went; the caller lowers sensitivity after its commit.
 */
export async function unfileByPerson(
  tx: Tx,
  f: { entityId: string; spaceId: string },
): Promise<boolean> {
  await lockPair(tx, f.entityId, f.spaceId)
  const removed = await tx
    .delete(entitySpace)
    .where(at(f.entityId, f.spaceId))
    .returning({ entityId: entitySpace.entityId })
  return removed.length > 0
}

// ---------- the app's placement ----------

export type AppPlacement = {
  entityId: string
  spaceId: string
  strength: PlacementStrength
  reason: PlacementReason
  /** The pinned example in the space the company resembles, when one does. */
  reasonExampleId: string | null
  confidence: number | null
}

/**
 * What an app placement did: `placed` filed it, `replaced` rewrote the
 * app's own row, `pinned` met a person's pin and left it, `refused` met a
 * person's standing refusal of that space for that record.
 */
export type AppPlaced = {
  readonly outcome: 'placed' | 'replaced' | 'pinned' | 'refused'
  readonly emit: DomainEvent | null
}

/**
 * Whether a person's refusal of this space for this record still stands: a
 * rejected `space_tag` suggestion (a dismissed proposal or a `Wrong`)
 * decided under the space's present criteria (`rejectionStands`).
 */
export async function refusalStands(
  tx: Tx,
  entityId: string,
  spaceId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ payload: suggestion.payload, decidedAt: suggestion.decidedAt })
    .from(suggestion)
    .where(
      and(
        eq(suggestion.entityId, entityId),
        eq(suggestion.kind, 'space_tag'),
        eq(suggestion.status, 'rejected'),
      ),
    )
  const decided = rows.flatMap((r) =>
    r.decidedAt !== null && readSpaceTagPayload(r.payload)?.spaceId === spaceId
      ? [r.decidedAt]
      : [],
  )
  if (decided.length === 0) return false
  const lines = await criteriaHistoryOn(tx, [spaceId])
  return decided.some((d) => rejectionStands(d, lines))
}

/**
 * The app files a company in a space with its strength and reason, or
 * rewrites its own earlier placement there. A pin is never touched, and a
 * standing refusal is never overridden.
 */
export async function placeByApp(tx: Tx, p: AppPlacement): Promise<AppPlaced> {
  await lockPair(tx, p.entityId, p.spaceId)
  if (await refusalStands(tx, p.entityId, p.spaceId))
    return { outcome: 'refused', emit: null }
  const rows = await tx
    .insert(entitySpace)
    .values({
      entityId: p.entityId,
      spaceId: p.spaceId,
      source: 'ai',
      confidence: p.confidence,
      createdBy: null,
      strength: p.strength,
      reason: p.reason,
      reasonExampleId: p.reasonExampleId,
      placedAt: sql`now()`,
    })
    .onConflictDoUpdate({
      target: [entitySpace.entityId, entitySpace.spaceId],
      set: {
        strength: p.strength,
        reason: p.reason,
        reasonExampleId: p.reasonExampleId,
        confidence: p.confidence,
        placedAt: sql`now()`,
      },
      setWhere: appRow,
    })
    .returning({ inserted: sql<boolean>`(xmax = 0)` })
  const row = rows.at(0)
  if (row === undefined) return { outcome: 'pinned', emit: null }
  if (!row.inserted) return { outcome: 'replaced', emit: null }
  return {
    outcome: 'placed',
    emit: await afterInsert(tx, p.entityId, p.spaceId),
  }
}

/**
 * The app takes back its own placement. A pin stays; whether a row went.
 * The caller lowers sensitivity after its commit.
 */
export async function unplaceByApp(
  tx: Tx,
  f: { entityId: string; spaceId: string },
): Promise<boolean> {
  await lockPair(tx, f.entityId, f.spaceId)
  const removed = await tx
    .delete(entitySpace)
    .where(and(at(f.entityId, f.spaceId), appRow))
    .returning({ entityId: entitySpace.entityId })
  return removed.length > 0
}

// ---------- a person's verdict on a placement ----------

export type PlacementVerdict = {
  entityId: string
  spaceId: string
  actorId: string
}

/** The filing row, locked for the verdict; refused when there is none. */
async function lockFiling(
  tx: Tx,
  entityId: string,
  spaceId: string,
): Promise<{ source: string; createdBy: string | null }> {
  await lockPair(tx, entityId, spaceId)
  const row = (
    await tx
      .select({ source: entitySpace.source, createdBy: entitySpace.createdBy })
      .from(entitySpace)
      .where(at(entityId, spaceId))
      .for('update')
  ).at(0)
  if (row === undefined) throw new FilingNotFound({ entityId, spaceId })
  return row
}

/**
 * `Keep`: the app's row becomes the pin of the person who pressed it, its
 * strength and reason kept and its day moved to now. A pin is already
 * kept; `kept` says whether anything changed.
 */
export async function keepPlacement(
  tx: Tx,
  v: PlacementVerdict,
): Promise<{ kept: boolean }> {
  const row = await lockFiling(tx, v.entityId, v.spaceId)
  if (!isAppRow(row)) return { kept: false }
  await tx
    .update(entitySpace)
    .set({ source: 'manual', createdBy: v.actorId, placedAt: sql`now()` })
    .where(at(v.entityId, v.spaceId))
  return { kept: true }
}

/** The space's path as names, for the label a `space_tag` payload carries. */
async function spaceLabel(tx: Tx, spaceId: string): Promise<string> {
  const row = (
    await tx.execute<{ label: string | null }>(sql`
      select string_agg(ae.canonical_name, ' / ' order by nlevel(anc.path)) as label
      from ${space} s
      join ${space} anc on anc.path @> s.path
      join ${entity} ae on ae.id = anc.entity_id
      where s.entity_id = ${spaceId}
    `)
  ).rows.at(0)
  const label = row?.label?.trim() ?? ''
  return label === '' ? 'A space' : label
}

/**
 * `Wrong`: the app's row goes, and the refusal is recorded as a rejected
 * `space_tag` suggestion decided by the person, so it stands until the
 * space's criteria next change, as a dismissed proposal does. A pin is
 * refused. Hands back the suggestion; the caller lowers sensitivity after
 * its commit.
 */
export async function markPlacementWrong(
  tx: Tx,
  v: PlacementVerdict,
): Promise<{ suggestionId: string }> {
  const row = await lockFiling(tx, v.entityId, v.spaceId)
  if (!isAppRow(row))
    throw new FilingPinned({ entityId: v.entityId, spaceId: v.spaceId })
  await tx.delete(entitySpace).where(at(v.entityId, v.spaceId))
  const now = new Date()
  const refusal = (
    await tx
      .insert(suggestion)
      .values({
        entityId: v.entityId,
        kind: 'space_tag',
        payload: {
          spaceId: v.spaceId,
          label: await spaceLabel(tx, v.spaceId),
        },
        proposedByType: 'system',
        proposedById: null,
        status: 'rejected',
        decidedBy: v.actorId,
        decidedAt: now,
        createdAt: now,
      })
      .returning({ id: suggestion.id })
  ).at(0)
  if (refusal === undefined)
    throw new Error('suggestion insert returned nothing')
  return { suggestionId: refusal.id }
}

/**
 * Mark a pinned company one of the space's examples, or unmark it. The
 * space row is locked first, so two marks racing for the fifth place
 * queue instead of making six. Whether the mark changed.
 */
export async function setPlacementExample(
  tx: Tx,
  e: { entityId: string; spaceId: string; isExample: boolean },
): Promise<{ changed: boolean }> {
  await tx
    .select({ id: space.entityId })
    .from(space)
    .where(eq(space.entityId, e.spaceId))
    .for('update')
  const row = (
    await tx
      .select({
        source: entitySpace.source,
        createdBy: entitySpace.createdBy,
        isExample: entitySpace.isExample,
        kind: entity.kind,
      })
      .from(entitySpace)
      .innerJoin(entity, eq(entity.id, entitySpace.entityId))
      .where(at(e.entityId, e.spaceId))
      .for('update', { of: entitySpace })
  ).at(0)
  if (row === undefined)
    throw new FilingNotFound({ entityId: e.entityId, spaceId: e.spaceId })
  if (row.isExample === e.isExample) return { changed: false }
  if (e.isExample) {
    if (isAppRow(row)) throw new ExampleRefused({ reason: 'not_pinned' })
    if (row.kind !== 'company')
      throw new ExampleRefused({ reason: 'not_company' })
    const marked = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(entitySpace)
      .where(
        and(
          eq(entitySpace.spaceId, e.spaceId),
          eq(entitySpace.isExample, true),
        ),
      )
    if ((marked.at(0)?.n ?? 0) >= EXAMPLES_PER_SPACE)
      throw new ExampleLimitReached({ spaceId: e.spaceId })
  }
  await tx
    .update(entitySpace)
    .set({ isExample: e.isExample })
    .where(at(e.entityId, e.spaceId))
  return { changed: true }
}

// ---------- a filing that changes record or space ----------

/** A filing row's own columns, without its address. */
type Provenance = Omit<typeof entitySpace.$inferSelect, 'entityId' | 'spaceId'>

const provenanceOf = (row: typeof entitySpace.$inferSelect): Provenance => ({
  source: row.source,
  confidence: row.confidence,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  strength: row.strength,
  reason: row.reason,
  reasonExampleId: row.reasonExampleId,
  placedAt: row.placedAt,
  isExample: row.isExample,
})

/** Refuse a sixth example in a space, the space row locked first. */
async function roomForExample(tx: Tx, spaceId: string): Promise<void> {
  await tx
    .select({ id: space.entityId })
    .from(space)
    .where(eq(space.entityId, spaceId))
    .for('update')
  const marked = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(entitySpace)
    .where(
      and(eq(entitySpace.spaceId, spaceId), eq(entitySpace.isExample, true)),
    )
  if ((marked.at(0)?.n ?? 0) >= EXAMPLES_PER_SPACE)
    throw new ExampleLimitReached({ spaceId })
}

/**
 * Before a merge repoints the loser's filings: where the loser holds a pin
 * and the survivor holds the app's placement in the same space, the
 * survivor's row takes the pin's columns, so the drop that follows removes
 * the placement and never what a person filed. Hands back each survivor row
 * as it was, for the merge snapshot.
 */
export async function pinWinsOnMerge(
  tx: Tx,
  loserId: string,
  winnerId: string,
): Promise<Array<typeof entitySpace.$inferSelect>> {
  const loserRows = await tx
    .select()
    .from(entitySpace)
    .where(eq(entitySpace.entityId, loserId))
  const before: Array<typeof entitySpace.$inferSelect> = []
  for (const pin of loserRows) {
    if (isAppRow(pin)) continue
    const placed = (
      await tx
        .select()
        .from(entitySpace)
        .where(at(winnerId, pin.spaceId))
        .for('update')
    ).at(0)
    if (placed === undefined || !isAppRow(placed)) continue
    await tx
      .update(entitySpace)
      .set(provenanceOf(pin))
      .where(at(winnerId, pin.spaceId))
    before.push(placed)
  }
  return before
}

/**
 * Move here: a record's filing in one space becomes its filing in another,
 * by the person who moved it. The moved row is their pin and keeps its
 * strength, reason, example it resembles and example mark; a mark the
 * target has no room for refuses. A pin already in the target stays as it
 * is. A placement already there becomes the mover's pin: it takes a moved
 * pin's columns whole, and keeps its own strength and reason when the moved
 * row was a placement too.
 * `moved` is false when there was no filing to move, `fresh` true when the
 * target gained a row, and `emit` is the `filed` that row owes. The caller lowers sensitivity after the
 * commit.
 */
export async function moveFiling(
  tx: Tx,
  m: {
    entityId: string
    fromSpaceId: string
    toSpaceId: string
    actorId: string
  },
): Promise<{ moved: boolean; fresh: boolean; emit: DomainEvent | null }> {
  // Both pairs, in one order, so two moves the other way cannot deadlock.
  for (const spaceId of [m.fromSpaceId, m.toSpaceId].sort())
    await lockPair(tx, m.entityId, spaceId)
  const from = (
    await tx
      .delete(entitySpace)
      .where(at(m.entityId, m.fromSpaceId))
      .returning()
  ).at(0)
  if (from === undefined) return { moved: false, fresh: false, emit: null }
  const carried: Provenance = {
    ...provenanceOf(from),
    source: 'manual',
    createdBy: m.actorId,
    createdAt: new Date(),
    placedAt: new Date(),
  }
  const there = (
    await tx
      .select()
      .from(entitySpace)
      .where(at(m.entityId, m.toSpaceId))
      .for('update')
  ).at(0)
  if (there !== undefined) {
    if (!isAppRow(there)) return { moved: true, fresh: false, emit: null }
    if (isAppRow(from)) {
      // Two placements: the target's own reading stands, and the mover's
      // choice makes it their pin, as filing it by hand would.
      await tx
        .update(entitySpace)
        .set({ source: 'manual', createdBy: m.actorId, placedAt: sql`now()` })
        .where(at(m.entityId, m.toSpaceId))
      return { moved: true, fresh: false, emit: null }
    }
    if (carried.isExample) await roomForExample(tx, m.toSpaceId)
    await tx.update(entitySpace).set(carried).where(at(m.entityId, m.toSpaceId))
    return { moved: true, fresh: false, emit: null }
  }
  if (carried.isExample) await roomForExample(tx, m.toSpaceId)
  await tx
    .insert(entitySpace)
    .values({ ...carried, entityId: m.entityId, spaceId: m.toSpaceId })
  return {
    moved: true,
    fresh: true,
    emit: await afterInsert(tx, m.entityId, m.toSpaceId),
  }
}

/**
 * A split's move: a record's filing in a space becomes its filing in the
 * space's new child, and who filed it does not change. An app row stays
 * the app's, its line and batch now `reason`'s over the passage and model
 * it was read by; a pin stays
 * the pin of the person who made it, its columns whole. The example mark
 * stays behind: the child marks its own. A row already in the child stays,
 * unless it is the app's and the moved row a pin, which wins.
 * `moved` is false when there was no filing in the parent, `pinned` whether
 * the moved row was a pin, and `emit` the `filed` a new child row owes.
 * The caller lowers sensitivity after the commit.
 */
export async function moveFilingInSplit(
  tx: Tx,
  m: {
    entityId: string
    fromSpaceId: string
    toSpaceId: string
    /** The moved app row's new line and batch; a pin keeps its own reason. */
    reason: PlacementReason
  },
): Promise<{ moved: boolean; pinned: boolean; emit: DomainEvent | null }> {
  for (const spaceId of [m.fromSpaceId, m.toSpaceId].sort())
    await lockPair(tx, m.entityId, spaceId)
  const from = (
    await tx
      .delete(entitySpace)
      .where(at(m.entityId, m.fromSpaceId))
      .returning()
  ).at(0)
  if (from === undefined) return { moved: false, pinned: false, emit: null }
  const pinned = !isAppRow(from)
  const carried: Provenance = pinned
    ? { ...provenanceOf(from), isExample: false }
    : {
        ...provenanceOf(from),
        // The passage and model it was read by stay; line and batch are new.
        reason: {
          ...(from.reason?.passage === undefined
            ? {}
            : { passage: from.reason.passage }),
          ...(from.reason?.model === undefined
            ? {}
            : { model: from.reason.model }),
          ...m.reason,
        },
        // The example it resembled is the parent's, not the child's.
        reasonExampleId: null,
        placedAt: new Date(),
        isExample: false,
      }
  const there = (
    await tx
      .select()
      .from(entitySpace)
      .where(at(m.entityId, m.toSpaceId))
      .for('update')
  ).at(0)
  if (there !== undefined) {
    if (pinned && isAppRow(there))
      await tx
        .update(entitySpace)
        .set(carried)
        .where(at(m.entityId, m.toSpaceId))
    return { moved: true, pinned, emit: null }
  }
  await tx
    .insert(entitySpace)
    .values({ ...carried, entityId: m.entityId, spaceId: m.toSpaceId })
  return {
    moved: true,
    pinned,
    emit: await afterInsert(tx, m.entityId, m.toSpaceId),
  }
}
