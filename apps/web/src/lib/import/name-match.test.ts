import { Effect } from 'effect'
import { asc, eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, importBatch, importRow, objectDef } from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { beginImportMappingProgram } from './mapping'
import {
  loadImportPreviewProgram,
  overruleImportNameMatchProgram,
  planImportProgram,
} from './plan'
import { commitImportProgram } from './commit'

/**
 * A sheet of bare names meets the companies already here: a name that is
 * exactly one live company's attaches to it, a name two share creates and
 * says so, and a person may overrule a match either way before commit.
 */

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const ME = FIXTURE_ACTOR.id

async function companiesObject(): Promise<string> {
  const row = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!row) throw new Error('companies missing')
  return row.id
}

const company = (name: string, domain: string) =>
  resolveEntity({
    kind: 'company',
    name,
    keys: { domain },
    source: { class: 'manual' },
  })

async function plannedNames(
  names: Array<string>,
  descriptions?: Array<string>,
): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'a'.repeat(64),
        filename: 'startups.csv',
        sizeBytes: 100,
        sheet: 'startups',
        sheets: ['startups'],
        headerRow: 0,
        header: descriptions === undefined ? ['Name'] : ['Name', 'Description'],
        mode: 'records',
        targetObjectId: await companiesObject(),
        rowCount: names.length,
        createdBy: ME,
      })
      .returning({ id: importBatch.id })
  ).at(0)
  if (!inserted) throw new Error('batch insert returned no row')
  await db.insert(importRow).values(
    names.map((name, i) => ({
      batchId: inserted.id,
      rowNum: i + 1,
      cells:
        descriptions === undefined ? [name] : [name, descriptions.at(i) ?? ''],
    })),
  )
  await Effect.runPromise(beginImportMappingProgram(inserted.id))
  await Effect.runPromise(planImportProgram(inserted.id))
  return inserted.id
}

const companyCount = async () =>
  (
    await db
      .select({ n: sql<number>`count(*)::int` })
      .from(entity)
      .where(eq(entity.kind, 'company'))
  ).at(0)?.n ?? 0

describe('a bare name', () => {
  it('attaches to the one company of that name, and creates beside two', async () => {
    const acme = await company('Acme', 'acme.co')
    const orbit = await company('Orbit Labs', 'orbit.co')
    await company('Twin', 'twin-one.co')
    await company('Twin', 'twin-two.co')
    const batchId = await plannedNames([
      '  ACME ',
      'Orbit   labs',
      'Acme Pvt Ltd',
      'Twin',
    ])
    const preview = await Effect.runPromise(
      loadImportPreviewProgram({ batchId, filter: 'all' }),
    )
    expect(
      preview?.rows.map((r) => [
        r.plan.verdict,
        r.plan.entityId ?? null,
        r.plan.sharedName ?? null,
      ]),
    ).toEqual([
      ['attach', acme.entityId, null],
      ['attach', orbit.entityId, null],
      ['create', null, null],
      ['create', null, 2],
    ])
    expect(preview?.counts).toMatchObject({ create: 2, attach: 2 })

    // Row 2 is somebody else's Orbit Labs: it creates after all.
    const out = await Effect.runPromise(
      overruleImportNameMatchProgram({ batchId, rowNum: 2, verdict: 'create' }),
    )
    expect(out.counts).toMatchObject({ create: 3, attach: 1 })
    // And back, then away again: the word is the person's to change.
    await Effect.runPromise(
      overruleImportNameMatchProgram({ batchId, rowNum: 2, verdict: 'attach' }),
    )
    await Effect.runPromise(
      overruleImportNameMatchProgram({ batchId, rowNum: 2, verdict: 'create' }),
    )
    // A row with no match has nothing to overrule.
    const refused = await Effect.runPromise(
      overruleImportNameMatchProgram({
        batchId,
        rowNum: 3,
        verdict: 'attach',
      }).pipe(Effect.flip),
    )
    expect('reason' in refused ? refused.reason : '').toBe(
      'Row 3 has no name match to return to',
    )

    const before = await companyCount()
    const run = await Effect.runPromise(
      commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
    )
    expect(run).toMatchObject({ failed: 0, attached: 1, written: 3 })
    expect((await companyCount()) - before).toBe(3)
    const rows = await db
      .select({ entityId: importRow.entityId })
      .from(importRow)
      .where(eq(importRow.batchId, batchId))
      .orderBy(asc(importRow.rowNum))
    expect(rows.at(0)?.entityId).toBe(acme.entityId)
    expect(rows.at(1)?.entityId).not.toBe(orbit.entityId)
  })

  it('fills what the matched record leaves blank and overwrites nothing it holds', async () => {
    const kept = await company('Keeper Works', 'keeper.co')
    const bare = await company('Blank Works', 'blank.co')
    await db
      .update(entity)
      .set({ values: { description: 'Written by a person.' } })
      .where(eq(entity.id, kept.entityId))
    const batchId = await plannedNames(
      ['Keeper Works', 'Blank Works'],
      ['From the sheet.', 'From the sheet.'],
    )
    const preview = await Effect.runPromise(
      loadImportPreviewProgram({ batchId, filter: 'all' }),
    )
    expect(preview?.rows.map((r) => r.plan.verdict)).toEqual([
      'attach',
      'attach',
    ])
    await Effect.runPromise(
      commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
    )
    const described = async (id: string) =>
      (
        await db
          .select({ values: entity.values })
          .from(entity)
          .where(eq(entity.id, id))
      ).at(0)?.values.description
    expect(await described(kept.entityId)).toBe('Written by a person.')
    expect(await described(bare.entityId)).toBe('From the sheet.')
  })
})
