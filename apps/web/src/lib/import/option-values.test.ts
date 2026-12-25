import { Effect, Exit } from 'effect'
import { and, asc, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { attribute, importBatch, importRow, objectDef } from '@spaces/db/schema'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import {
  beginImportMappingProgram,
  loadImportMappingProgram,
  mapImportColumnProgram,
  pickImportOptionValueProgram,
} from './mapping'
import { planImportProgram } from './plan'

/**
 * The value panel: a select column's values no option spells, listed with
 * their rows, each given an option or left empty by hand, and the plan
 * reading the column through those picks. Companies' seeded Funding stage
 * is the select: Pre-seed, Seed, Series A, Series B+, Public, Bootstrapped.
 */

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const STAGE_COLUMN = 2

async function companies() {
  const object = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!object) throw new Error('companies missing')
  const stage = (
    await db
      .select({ id: attribute.id })
      .from(attribute)
      .where(
        and(
          eq(attribute.objectId, object.id),
          eq(attribute.slug, 'funding_stage'),
        ),
      )
  ).at(0)
  if (!stage) throw new Error('funding stage missing')
  return { objectId: object.id, stageId: stage.id }
}

/** A staged company batch on the mapping step: column 2 is `Funding stage`. */
async function stagedBatch(rows: Array<Array<string>>): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'f'.repeat(64),
        filename: 'rounds.csv',
        sizeBytes: 100,
        sheet: 'rounds',
        sheets: ['rounds'],
        headerRow: 0,
        header: ['Name', 'Domain', 'Funding stage'],
        mode: 'records',
        targetObjectId: (await companies()).objectId,
        rowCount: rows.length,
        createdBy: FIXTURE_ACTOR.id,
      })
      .returning({ id: importBatch.id })
  ).at(0)
  if (!inserted) throw new Error('batch insert returned no row')
  await db
    .insert(importRow)
    .values(
      rows.map((cells, i) => ({ batchId: inserted.id, rowNum: i + 1, cells })),
    )
  await Effect.runPromise(beginImportMappingProgram(inserted.id))
  return inserted.id
}

const ROWS = [
  ['Acme', 'acme.example', 'Pre Seed'],
  ['Bolt', 'bolt.example', 'Angel'],
  ['Cora', 'cora.example', 'angel '],
  ['Dyna', 'dyna.example', 'Unknown'],
  ['Echo', 'echo.example', 'Grant'],
]

const stageView = async (batchId: string) => {
  const v = await Effect.runPromise(loadImportMappingProgram(batchId))
  return v?.columns.at(STAGE_COLUMN)
}

const pick = (batchId: string, value: string, optionId: string | null) =>
  Effect.runPromiseExit(
    pickImportOptionValueProgram({
      batchId,
      column: STAGE_COLUMN,
      value,
      optionId,
    }),
  )

describe('the value panel', () => {
  it('lists the values no option spells, and the plan reads each pick', async () => {
    const { stageId } = await companies()
    const batchId = await stagedBatch(ROWS)
    const before = await stageView(batchId)
    // `Pre Seed` reads as Pre-seed by itself, so only three values need a pick.
    expect(before?.optionValues?.values).toEqual([
      { key: 'angel', label: 'Angel', rows: 2, picked: false, optionId: null },
      {
        key: 'unknown',
        label: 'Unknown',
        rows: 1,
        picked: false,
        optionId: null,
      },
      { key: 'grant', label: 'Grant', rows: 1, picked: false, optionId: null },
    ])
    expect(before?.optionValues?.options.map((o) => o.id)).toContain('seed')
    expect(before?.parsed).toBe(1)

    expect(Exit.isSuccess(await pick(batchId, 'ANGEL', 'seed'))).toBe(true)
    expect(Exit.isSuccess(await pick(batchId, 'Unknown', null))).toBe(true)
    const after = await stageView(batchId)
    expect(after?.parsed).toBe(4)
    expect(
      after?.optionValues?.values.map((v) => [v.key, v.picked, v.optionId]),
    ).toEqual([
      ['angel', true, 'seed'],
      ['unknown', true, null],
      ['grant', false, null],
    ])

    // A date order or Create missing re-sends the target; the picks stay.
    await Effect.runPromise(
      mapImportColumnProgram({
        batchId,
        column: STAGE_COLUMN,
        target: { target: 'attribute', attributeId: stageId },
      }),
    )
    expect((await stageView(batchId))?.parsed).toBe(4)

    await Effect.runPromise(planImportProgram(batchId))
    const plans = (
      await db
        .select({ plan: importRow.plan })
        .from(importRow)
        .where(eq(importRow.batchId, batchId))
        .orderBy(asc(importRow.rowNum))
    ).map((r) => r.plan)
    expect(plans.map((p) => p?.patch[stageId] ?? null)).toEqual([
      'pre_seed',
      'seed',
      'seed',
      null,
      null,
    ])
    // Left empty is no value and no complaint; an unpicked value is skipped.
    expect(plans.at(3)?.skippedCells).toEqual([])
    expect(plans.at(4)?.skippedCells.map((c) => c.raw)).toEqual(['Grant'])
  })

  it('refuses a value the column does not need, and an option not offered', async () => {
    const batchId = await stagedBatch(ROWS)
    expect(Exit.isFailure(await pick(batchId, 'Pre Seed', 'seed'))).toBe(true)
    expect(Exit.isFailure(await pick(batchId, 'Series C', 'seed'))).toBe(true)
    expect(Exit.isFailure(await pick(batchId, 'Angel', 'series_c'))).toBe(true)
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          pickImportOptionValueProgram({
            batchId,
            column: 1,
            value: 'acme.example',
            optionId: null,
          }),
        ),
      ),
    ).toBe(true)
  })
})
