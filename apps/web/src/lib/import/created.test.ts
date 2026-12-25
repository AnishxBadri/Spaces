import { Effect } from 'effect'
import { and, asc, eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  attribute,
  attributeEvent,
  entity,
  importBatch,
  importRow,
  objectDef,
} from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { beginImportMappingProgram, mapImportColumnProgram } from './mapping'
import { planImportProgram } from './plan'
import { commitImportProgram } from './commit'
import type { ColumnTarget } from '@spaces/core/import/mapping'

/**
 * The old tool's created date: a record the import creates is born on the
 * sheet's day — its creation time and the history its birth wrote — and a
 * record it attaches keeps its own. A deal's time in stage starts there.
 */

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const ME = FIXTURE_ACTOR.id

async function objectId(slug: string): Promise<string> {
  const row = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, slug))
  ).at(0)
  if (!row) throw new Error(`object ${slug} missing`)
  return row.id
}

async function attributeId(object: string, slug: string): Promise<string> {
  const row = (
    await db
      .select({ id: attribute.id })
      .from(attribute)
      .where(
        and(
          eq(attribute.objectId, await objectId(object)),
          eq(attribute.slug, slug),
        ),
      )
  ).at(0)
  if (!row) throw new Error(`${object}.${slug} missing`)
  return row.id
}

/** A batch staged, mapped by the guess and then `adjust`, planned and committed. */
async function imported(
  header: Array<string>,
  rows: Array<Array<string>>,
  object: string,
  adjust: (batchId: string) => Promise<Array<[number, ColumnTarget]>>,
) {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'f'.repeat(64),
        filename: 'old-tool.csv',
        sizeBytes: 100,
        sheet: 'old-tool',
        sheets: ['old-tool'],
        headerRow: 0,
        header,
        mode: 'records',
        targetObjectId: await objectId(object),
        rowCount: rows.length,
        createdBy: ME,
      })
      .returning({ id: importBatch.id })
  ).at(0)
  if (!inserted) throw new Error('batch insert returned no row')
  const batchId = inserted.id
  await db
    .insert(importRow)
    .values(rows.map((cells, i) => ({ batchId, rowNum: i + 1, cells })))
  await Effect.runPromise(beginImportMappingProgram(batchId))
  for (const [column, target] of await adjust(batchId))
    await Effect.runPromise(mapImportColumnProgram({ batchId, column, target }))
  await Effect.runPromise(planImportProgram(batchId))
  const run = await Effect.runPromise(
    commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
  )
  expect(run.failed).toBe(0)
  return db
    .select({ entityId: importRow.entityId, plan: importRow.plan })
    .from(importRow)
    .where(eq(importRow.batchId, batchId))
    .orderBy(asc(importRow.rowNum))
}

/** A record's creation day and the days its value events carry, in UTC. */
async function daysOf(id: string) {
  const born = (
    await db
      .select({
        day: sql<string>`(${entity.createdAt} at time zone 'UTC')::date::text`,
      })
      .from(entity)
      .where(eq(entity.id, id))
  ).at(0)?.day
  const events = await db
    .selectDistinct({
      day: sql<string>`(${attributeEvent.at} at time zone 'UTC')::date::text`,
    })
    .from(attributeEvent)
    .where(eq(attributeEvent.entityId, id))
  return { born, events: events.map((e) => e.day).sort() }
}

const created: ColumnTarget = { target: 'created', dateOrder: 'dmy' }

describe('a created column', () => {
  it('dates a created company and its birth values; an attached one keeps its own', async () => {
    const held = await resolveEntity({
      kind: 'company',
      name: 'Held Co',
      keys: { domain: 'held.co' },
      source: { class: 'manual' },
    })
    const today = new Date().toISOString().slice(0, 10)
    const rows = await imported(
      ['Name', 'Domain', 'Created At'],
      [
        ['Old Co', 'old.co', '03/04/2024'],
        ['Held Co', 'held.co', '05/06/2022'],
        ['Soon Co', 'soon.co', '01/01/2999'],
      ],
      'companies',
      () => Promise.resolve([[2, created]]),
    )
    const [old, attached, soon] = rows
    expect(await daysOf(old.entityId ?? '')).toEqual({
      born: '2024-04-03',
      events: ['2024-04-03'],
    })
    expect(attached.entityId).toBe(held.entityId)
    expect((await daysOf(held.entityId)).born).toBe(today)
    // A day still to come is a cell the row lands without.
    expect(soon.plan?.skippedCells).toEqual([
      { column: 2, raw: '01/01/2999', reason: 'a day still to come' },
    ])
    expect((await daysOf(soon.entityId ?? '')).born).toBe(today)
  })

  it('dates a deal, the company it makes, and the stage it entered', async () => {
    const company = await attributeId('deals', 'company')
    const [row] = await imported(
      ['Company', 'Stage', 'Created At'],
      [['Staged Co', 'Screening', '10/02/2023']],
      'deals',
      () =>
        Promise.resolve([
          [
            0,
            { target: 'attribute', attributeId: company, createMissing: true },
          ],
          [2, created],
        ]),
    )
    const deal = row.entityId ?? ''
    expect(await daysOf(deal)).toEqual({
      born: '2023-02-10',
      events: ['2023-02-10'],
    })
    const made = Object.values(row.plan?.alsoCreated ?? {}).at(0) ?? ''
    expect((await daysOf(made)).born).toBe('2023-02-10')
    const stage = await db
      .select({
        day: sql<string>`(${attributeEvent.at} at time zone 'UTC')::date::text`,
      })
      .from(attributeEvent)
      .where(
        and(
          eq(attributeEvent.entityId, deal),
          eq(attributeEvent.attrSlug, 'stage'),
        ),
      )
    expect(stage.map((s) => s.day)).toEqual(['2023-02-10'])
  })
})
