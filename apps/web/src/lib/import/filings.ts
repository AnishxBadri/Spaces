import { Effect } from 'effect'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import {
  entity,
  entitySpace,
  importBatch,
  importRow,
  space,
} from '@spaces/db/schema'
import { tallySpaces } from '@spaces/core/import/spaces'
import { unplaceByApp } from '@spaces/core/writes/filings/write'
import { liveSpaceSql } from '#/lib/spaces/live'
import { restampUntagged, untagByHand } from '#/lib/spaces/tag'
import { ImportFailed, ImportNotFound, ImportRefused } from './stage'
import type { ImportSpace } from '@spaces/core/import/spaces'
import type { ImportFiling } from '@spaces/db/schema/import'
import type { ImportFailure } from './stage'

/**
 * An import's filings into spaces, read and taken back: the live spaces a
 * label may name, what a preview will file, what a commit filed, and
 * `Remove these filings`. A records batch has no undo; this is how its
 * filings come out again, and only its own.
 * - Outside the server-fns barrel's modules: a plain export there ships to
 *   the browser.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ImportFailed({ cause }) })

/** Live spaces — none archived above, none merged away — for the label fit. */
export const liveImportSpaces = () =>
  query((): Promise<Array<ImportSpace>> =>
    db
      .select({
        id: space.entityId,
        name: entity.canonicalName,
        parentId: space.parentId,
      })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(liveSpaceSql, isNull(entity.mergedIntoId))),
  )

const namesOf = (ids: ReadonlyArray<string>) =>
  query(async () => {
    if (ids.length === 0) return new Map<string, string>()
    const rows = await db
      .select({ id: entity.id, name: entity.canonicalName })
      .from(entity)
      .where(inArray(entity.id, [...ids]))
    return new Map(rows.map((r) => [r.id, r.name]))
  })

/** A space's line in the preview's summary or the batch report. */
export type SpaceLine = { id: string; name: string; count: number }

export type PreviewSpaces = {
  /** Records each space will take, by name. */
  lines: Array<SpaceLine>
  /** Landing rows whose labels map to no space. */
  unmatched: number
}

const byName = (a: SpaceLine, b: SpaceLine) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id)

/** What the planned batch will file; null when no row names a space. */
export const loadPreviewSpaces = Effect.fn('loadPreviewSpaces')(function* (
  batchId: string,
): Effect.fn.Return<PreviewSpaces | null, ImportFailed> {
  const into = alias(importRow, 'into_row')
  const rows = yield* query(() =>
    db
      .select({ rowNum: importRow.rowNum, plan: importRow.plan })
      .from(importRow)
      .where(
        and(
          eq(importRow.batchId, batchId),
          // Every link of a mergedInto chain is read, so a folded row's space lands even when its landing row names none.
          sql`(jsonb_exists(${importRow.plan}, 'spaces') or jsonb_exists(${importRow.plan}, 'unmappedLabels') or jsonb_exists(${importRow.plan}, 'mergedInto') or ${importRow.rowNum} in (select (${into.plan} ->> 'mergedInto')::int from ${importRow} as "into_row" where ${into.batchId} = ${batchId} and jsonb_exists(${into.plan}, 'mergedInto')))`,
        ),
      ),
  )
  const tally = tallySpaces(
    rows.flatMap((r) => (r.plan ? [{ rowNum: r.rowNum, plan: r.plan }] : [])),
  )
  if (tally.bySpace.size === 0 && tally.unmatched === 0) return null
  const names = yield* namesOf([...tally.bySpace.keys()])
  return {
    lines: [...tally.bySpace]
      .map(([id, count]) => ({ id, name: names.get(id) ?? 'A space', count }))
      .sort(byName),
    unmatched: tally.unmatched,
  }
})

/** The filings every receipt of the batch names. */
const receiptFilings = (batchId: string) =>
  query(() =>
    db
      .select({ plan: importRow.plan })
      .from(importRow)
      .where(
        and(
          eq(importRow.batchId, batchId),
          sql`jsonb_exists(${importRow.plan}, 'filed')`,
        ),
      )
      .then((rows) =>
        rows.flatMap((r): Array<ImportFiling> => r.plan?.filed ?? []),
      ),
  )

/**
 * The app's own rows the batch's `Place n companies` wrote: an `ai` row with
 * no person on it whose reason names the batch. A person's pin since is not
 * one, so nothing here reaches it.
 */
const batchPlacedSql = (batchId: string) =>
  and(
    eq(entitySpace.source, 'ai'),
    isNull(entitySpace.createdBy),
    sql`${entitySpace.reason} ->> 'batchId' = ${batchId}`,
  )

const batchPlacements = (batchId: string) =>
  query(() =>
    db
      .select({
        entityId: entitySpace.entityId,
        spaceId: entitySpace.spaceId,
      })
      .from(entitySpace)
      .where(batchPlacedSql(batchId)),
  )

/**
 * A space the batch filed into: how many its receipts filed, how many of
 * those still count there, and how many the batch's placement run has there.
 */
export type ReceiptSpace = SpaceLine & { standing: number; placed: number }

/** The batch report's per-space lines; empty when the batch filed nothing. */
export const loadReceiptSpaces = Effect.fn('loadReceiptSpaces')(function* (
  batchId: string,
): Effect.fn.Return<Array<ReceiptSpace>, ImportFailed> {
  const filings = yield* receiptFilings(batchId)
  const placements = yield* batchPlacements(batchId)
  const counts = new Map<
    string,
    { count: number; standing: number; placed: number }
  >()
  const line = (spaceId: string) => {
    const c = counts.get(spaceId) ?? { count: 0, standing: 0, placed: 0 }
    counts.set(spaceId, c)
    return c
  }
  for (const p of placements) line(p.spaceId).placed += 1
  if (filings.length === 0 && placements.length === 0) return []
  const standing =
    filings.length === 0
      ? []
      : yield* query(() =>
          db
            .select({
              entityId: entitySpace.entityId,
              spaceId: entitySpace.spaceId,
            })
            .from(entitySpace)
            .where(
              and(
                // An adjacent filing counts nowhere, here as in the space's head.
                eq(entitySpace.strength, 'does'),
                inArray(entitySpace.entityId, [
                  ...new Set(filings.map((f) => f.entityId)),
                ]),
                inArray(entitySpace.spaceId, [
                  ...new Set(filings.map((f) => f.spaceId)),
                ]),
              ),
            ),
        )
  const there = new Set(standing.map((s) => `${s.entityId}:${s.spaceId}`))
  for (const f of filings) {
    const c = line(f.spaceId)
    c.count += 1
    if (there.has(`${f.entityId}:${f.spaceId}`)) c.standing += 1
  }
  const names = yield* namesOf([...counts.keys()])
  return [...counts]
    .map(([id, c]) => ({ id, name: names.get(id) ?? 'A space', ...c }))
    .sort(byName)
})

/** The sentence a caller shows for a removal that did not run. */
export function filingsMessage(failure: unknown): string {
  if (failure instanceof ImportRefused) return failure.reason
  if (failure instanceof ImportNotFound) return 'This import no longer exists'
  return 'Could not remove these filings'
}

/**
 * `Remove these filings`: of the filings the batch's receipts name in one
 * space, those still there come out through the one untag writer, and the
 * app's rows the batch's placement run wrote there through the app's own,
 * in one transaction; each record's sensitivity is restamped after it.
 * Nothing the batch did not file is touched, and a placement a person has
 * pinned since stays. Answers how many came out.
 */
export const removeImportFilingsProgram = Effect.fn(
  'removeImportFilingsProgram',
)(function* (input: {
  batchId: string
  spaceId: string
  actorId: string
}): Effect.fn.Return<{ removed: number }, ImportFailure> {
  const batch = yield* query(() =>
    db
      .select({ id: importBatch.id })
      .from(importBatch)
      .where(eq(importBatch.id, input.batchId))
      .then((rows) => rows.at(0)),
  )
  if (!batch) return yield* new ImportNotFound()
  const ids = [
    ...new Set(
      (yield* receiptFilings(input.batchId))
        .filter((f) => f.spaceId === input.spaceId)
        .map((f) => f.entityId),
    ),
  ]
  const removed = yield* query(() =>
    db.transaction(async (tx) => {
      const placed = await tx
        .select({ entityId: entitySpace.entityId })
        .from(entitySpace)
        .where(
          and(
            eq(entitySpace.spaceId, input.spaceId),
            batchPlacedSql(input.batchId),
          ),
        )
      const unplaced: Array<string> = []
      for (const { entityId } of placed)
        if (await unplaceByApp(tx, { entityId, spaceId: input.spaceId }))
          unplaced.push(entityId)
      if (ids.length === 0) return unplaced
      const present = await tx
        .select({ entityId: entitySpace.entityId })
        .from(entitySpace)
        .where(
          and(
            eq(entitySpace.spaceId, input.spaceId),
            inArray(entitySpace.entityId, ids),
          ),
        )
        .for('update')
      for (const { entityId } of present)
        await untagByHand(tx, {
          entityId,
          spaceId: input.spaceId,
          actorId: input.actorId,
        })
      return [...unplaced, ...present.map((p) => p.entityId)]
    }),
  )
  for (const entityId of removed)
    yield* Effect.promise(() =>
      restampUntagged(entityId, input.spaceId).catch((err: unknown) =>
        console.error('[import] restamp after removing a filing failed', err),
      ),
    )
  return { removed: removed.length }
})
