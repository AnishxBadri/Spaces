import { Effect } from 'effect'
import { and, asc, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  attribute,
  entity,
  importBatch,
  importRow,
  objectDef,
} from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { beginImportMappingProgram, mapImportColumnProgram } from './mapping'
import { loadImportPreviewProgram, planImportProgram } from './plan'
import { commitImportProgram } from './commit'
import type { ColumnTarget } from '@spaces/core/import/mapping'

/**
 * One pass for a row that holds a company, a deal and a founder: the deal
 * import's reference columns make or find the company and the person, and
 * `related` columns carry their fields. A record found on the row's key
 * keeps what it holds; a blank takes the row's value.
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

async function stagedBatch(
  header: Array<string>,
  rows: Array<Array<string>>,
  targetObjectId: string,
): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'e'.repeat(64),
        filename: 'pipeline.csv',
        sizeBytes: 100,
        sheet: 'pipeline',
        sheets: ['pipeline'],
        headerRow: 0,
        header,
        mode: 'records',
        targetObjectId,
        rowCount: rows.length,
        createdBy: ME,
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

const map = (batchId: string, column: number, target: ColumnTarget) =>
  Effect.runPromise(mapImportColumnProgram({ batchId, column, target }))

async function valuesOf(id: string) {
  const row = (
    await db
      .select({ name: entity.canonicalName, values: entity.values })
      .from(entity)
      .where(eq(entity.id, id))
  ).at(0)
  if (!row) throw new Error(`entity ${id} missing`)
  return row
}

describe('a deal sheet in one pass', () => {
  it('makes or finds each row’s company and founder, and fills their fields', async () => {
    const known = await resolveEntity({
      kind: 'company',
      name: 'Known Co',
      keys: { domain: 'known.co' },
      source: { class: 'manual' },
      values: { description: 'Old words.' },
    })
    const renamed = await resolveEntity({
      kind: 'company',
      name: 'Old Name',
      keys: { domain: 'renamed.co' },
      source: { class: 'manual' },
    })
    const batchId = await stagedBatch(
      ['Company Name', 'Website', 'Description', 'Founder', 'Founder Email'],
      [
        [
          'Acme',
          'https://acme.com',
          'Builds rockets.',
          'Asha Rao',
          'asha@acme.com',
        ],
        ['Known Co', 'known.co', 'New words.', 'Ravi Iyer', 'ravi@known.co'],
        [
          'Renamed Co',
          'renamed.co',
          'Fresh words.',
          'Mira Shah',
          'mira@renamed.co',
        ],
      ],
      await objectId('deals'),
    )
    const company = await attributeId('deals', 'company')
    const people = await attributeId('deals', 'people')
    await map(batchId, 0, {
      target: 'attribute',
      attributeId: company,
      createMissing: true,
    })
    await map(batchId, 1, {
      target: 'related',
      via: company,
      field: { kind: 'identity', key: 'domain' },
    })
    await map(batchId, 2, {
      target: 'related',
      via: company,
      field: {
        kind: 'attribute',
        attributeId: await attributeId('companies', 'description'),
      },
    })
    await map(batchId, 3, {
      target: 'attribute',
      attributeId: people,
      createMissing: true,
    })
    await map(batchId, 4, {
      target: 'related',
      via: people,
      field: { kind: 'identity', key: 'email' },
    })
    await Effect.runPromise(planImportProgram(batchId))

    const preview = await Effect.runPromise(
      loadImportPreviewProgram({ batchId, filter: 'all' }),
    )
    expect(preview?.related).toEqual([
      { plural: 'Companies', create: 1, attach: 2 },
      { plural: 'People', create: 3, attach: 0 },
    ])
    // No name column: each deal takes its company's name.
    expect(preview?.rows.map((r) => r.plan.name)).toEqual([
      'Acme',
      'Known Co',
      'Old Name',
    ])

    const run = await Effect.runPromise(
      commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
    )
    expect(run.failed).toBe(0)
    const rows = await db
      .select({ entityId: importRow.entityId })
      .from(importRow)
      .where(eq(importRow.batchId, batchId))
      .orderBy(asc(importRow.rowNum))
    const deals = await Promise.all(rows.map((r) => valuesOf(r.entityId ?? '')))
    const [acmeDeal, knownDeal, renamedDeal] = deals

    // Born: the company on its domain with its description, the founder on
    // their address and at the company, the deal on both.
    const acme = await valuesOf(String(acmeDeal.values.company))
    expect(acme.name).toBe('Acme')
    expect(acme.values.domains).toEqual(['acme.com'])
    expect(acme.values.description).toBe('Builds rockets.')
    const [asha] = Array.isArray(acmeDeal.values.people)
      ? acmeDeal.values.people
      : []
    const founder = await valuesOf(String(asha))
    expect(founder.values.emails).toEqual(['asha@acme.com'])
    expect(founder.values.companies).toEqual([acmeDeal.values.company])

    // Found on their domain: a held value stays, a blank takes the row's.
    expect(knownDeal.values.company).toBe(known.entityId)
    expect((await valuesOf(known.entityId)).values.description).toBe(
      'Old words.',
    )
    expect(renamedDeal.values.company).toBe(renamed.entityId)
    expect((await valuesOf(renamed.entityId)).values.description).toBe(
      'Fresh words.',
    )
  })

  it('refuses a related column whose reference no column maps', async () => {
    const batchId = await stagedBatch(
      ['Deal', 'Website'],
      [['Seed', 'acme.com']],
      await objectId('deals'),
    )
    await map(batchId, 0, { target: 'name' })
    await map(batchId, 1, {
      target: 'related',
      via: await attributeId('deals', 'company'),
      field: { kind: 'identity', key: 'domain' },
    })
    const failure = await Effect.runPromise(
      planImportProgram(batchId).pipe(Effect.flip),
    )
    expect('reason' in failure ? failure.reason : '').toBe(
      'B · Website fills the company, but no column is mapped to Company',
    )
  })
})
