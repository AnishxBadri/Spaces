import { Effect } from 'effect'
import { and, asc, eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  attribute,
  entity,
  entitySpace,
  importBatch,
  importRow,
  objectDef,
  space,
} from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { QUEUES } from '@spaces/core/queue/names'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { enqueued } from '#/test/queue-stub'
import { runHeldDecisionProgram } from '#/lib/inbox/held-commit'
import { tagIntoSpaceProgram } from '#/lib/spaces/hand-tag'
import { tagByHand } from '#/lib/spaces/tag'
import { beginImportMappingProgram, mapImportColumnProgram } from './mapping'
import { loadImportPreviewProgram, planImportProgram } from './plan'
import { commitImportProgram, loadImportReceiptProgram } from './commit'
import { removeImportFilingsProgram } from './filings'
import type { ColumnTarget } from '@spaces/core/import/mapping'

/**
 * A `spaces` column end to end: the header arrives mapped, the preview
 * counts per space, the commit files the row's record (a deal's company)
 * by hand and names only what it inserted, and `Remove these filings` takes
 * back exactly those. The starter taxonomy is seeded: Fintech, Data centers
 * › Cooling, Aerospace › In-space manufacturing.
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

async function spaceId(name: string): Promise<string> {
  const row = (
    await db
      .select({ id: space.entityId })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(eq(entity.canonicalName, name))
  ).at(0)
  if (!row) throw new Error(`space ${name} missing`)
  return row.id
}

/** A staged batch, mapped by the auto-guess (plus `adjust`) and planned. */
async function plannedBatch(
  header: Array<string>,
  rows: Array<Array<string>>,
  targetObjectId: string,
  adjust: Array<{ column: number; target: ColumnTarget }> = [],
): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'd'.repeat(64),
        filename: 'sheet.csv',
        sizeBytes: 100,
        sheet: 'sheet',
        sheets: ['sheet'],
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
  for (const a of adjust)
    await Effect.runPromise(
      mapImportColumnProgram({ batchId: inserted.id, ...a }),
    )
  await Effect.runPromise(planImportProgram(inserted.id))
  return inserted.id
}

const commit = (batchId: string) =>
  Effect.runPromise(
    commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
  )

async function rowsOf(batchId: string) {
  return db
    .select({
      rowNum: importRow.rowNum,
      entityId: importRow.entityId,
      plan: importRow.plan,
    })
    .from(importRow)
    .where(eq(importRow.batchId, batchId))
    .orderBy(asc(importRow.rowNum))
}

/** The spaces a record is filed in, by name. */
async function filedIn(entityId: string): Promise<Array<string>> {
  const rows = await db
    .select({ name: entity.canonicalName })
    .from(entitySpace)
    .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
    .where(eq(entitySpace.entityId, entityId))
  return rows.map((r) => r.name).sort()
}

const filingCount = async () =>
  (
    await db.execute<{ n: number }>(
      sql`select count(*)::int as n from entity_space`,
    )
  ).rows[0].n

/** The same sheet under another set of companies: a file's tests share its database. */
const companySheet = (tag: string) => [
  [`Acme ${tag}`, `acme-${tag}.com`, 'Fintech'],
  [`Globex ${tag}`, `globex-${tag}.com`, 'Fintech; Cooling'],
  [`Initech ${tag}`, `initech-${tag}.com`, 'Mars'],
  [`Hooli ${tag}`, `hooli-${tag}.com`, 'Data centers / Cooling'],
]

describe('a company CSV with a sector column', () => {
  it('arrives mapped, counts per space, files the companies, and files nothing twice', async () => {
    const companies = await objectId('companies')
    const fintech = await spaceId('Fintech')
    const cooling = await spaceId('Cooling')
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Sector'],
      companySheet('one'),
      companies,
    )
    const batch = (
      await db.select().from(importBatch).where(eq(importBatch.id, batchId))
    ).at(0)
    expect(batch?.mapping?.at(2)).toEqual({
      target: 'spaces',
      labels: {
        fintech,
        cooling,
        mars: null,
        'data centers / cooling': cooling,
      },
    })

    const preview = await Effect.runPromise(
      loadImportPreviewProgram({ batchId, filter: 'all' }),
    )
    expect(preview?.spaces).toEqual({
      lines: [
        { id: cooling, name: 'Cooling', count: 2 },
        { id: fintech, name: 'Fintech', count: 2 },
      ],
      unmatched: 1,
    })

    const run = await commit(batchId)
    expect(run.written).toBe(4)
    const [acme, globex, initech, hooli] = await rowsOf(batchId)
    if (!acme.entityId || !globex.entityId || !initech.entityId)
      throw new Error('a row did not land')
    expect(await filedIn(acme.entityId)).toEqual(['Fintech'])
    expect(await filedIn(globex.entityId)).toEqual(['Cooling', 'Fintech'])
    // A label that matches nothing files nothing, and the row still lands.
    expect(await filedIn(initech.entityId)).toEqual([])
    expect(initech.plan?.filed).toBeUndefined()
    expect(globex.plan?.filed).toEqual([
      { entityId: globex.entityId, spaceId: fintech },
      { entityId: globex.entityId, spaceId: cooling },
    ])
    expect(hooli.plan?.filed).toHaveLength(1)

    // Filed by hand: one `space.tagged` line each.
    const tagged = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from activity where verb = 'space.tagged' and actor_id = ${ME}`,
    )
    expect(tagged.rows[0].n).toBe(4)

    const receipt = await Effect.runPromise(
      loadImportReceiptProgram({ batchId, filter: 'all' }),
    )
    expect(receipt?.spaces).toEqual([
      { id: cooling, name: 'Cooling', count: 2, standing: 2, placed: 0 },
      { id: fintech, name: 'Fintech', count: 2, standing: 2, placed: 0 },
    ])

    // The committed batch run again, and the same file imported again.
    const before = await filingCount()
    await commit(batchId)
    const again = await plannedBatch(
      ['Name', 'Domain', 'Sector'],
      companySheet('one'),
      companies,
    )
    expect((await commit(again)).attached).toBe(4)
    expect(await filingCount()).toBe(before)
    expect(
      (await rowsOf(again)).every((r) => r.plan?.filed === undefined),
    ).toBe(true)
  })
})

describe('a row that attaches to a company already in the space', () => {
  it("counts a folded row's space when the row it folds into names none", async () => {
    const fintech = await spaceId('Fintech')
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Sector'],
      [
        ['Tessellate', 'tessellate.example', ''],
        ['Tessellate', 'tessellate.example', 'Fintech'],
      ],
      await objectId('companies'),
    )
    const preview = await Effect.runPromise(
      loadImportPreviewProgram({ batchId, filter: 'all' }),
    )
    expect(preview?.spaces).toEqual({
      lines: [{ id: fintech, name: 'Fintech', count: 1 }],
      unmatched: 0,
    })
    await commit(batchId)
    const receipt = await Effect.runPromise(
      loadImportReceiptProgram({ batchId, filter: 'all' }),
    )
    expect(receipt?.spaces.map((s) => [s.id, s.count])).toEqual([[fintech, 1]])
  })

  it('writes no second filing and names only the new one', async () => {
    const fintech = await spaceId('Fintech')
    const aerospace = await spaceId('Aerospace')
    const acme = await resolveEntity({
      kind: 'company',
      name: 'Acme',
      keys: { domain: 'acme.com' },
      source: { class: 'manual' },
    })
    await db.transaction((tx) =>
      tagByHand(tx, { entityId: acme.entityId, spaceId: fintech, actorId: ME }),
    )
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Industry'],
      [['Acme', 'acme.com', 'fintech, aerospace']],
      await objectId('companies'),
    )
    await commit(batchId)
    const [row] = await rowsOf(batchId)
    expect(row.entityId).toBe(acme.entityId)
    expect(row.plan?.filed).toEqual([
      { entityId: acme.entityId, spaceId: aerospace },
    ])
    expect(await filedIn(acme.entityId)).toEqual(['Aerospace', 'Fintech'])
  })
})

describe("an import's filings and auto-enrich", () => {
  it('queue no enrichment run, while a hand filing of the same company does', async () => {
    const runs = () => enqueued.filter((e) => e.name === QUEUES.enrichmentRun)
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Industry'],
      [
        ['Umbrella', 'umbrella.com', 'Fintech'],
        ['Soylent', 'soylent.com', 'Fintech'],
      ],
      await objectId('companies'),
    )
    enqueued.length = 0
    await commit(batchId)
    const [umbrella, soylent] = await rowsOf(batchId)
    expect(umbrella.plan?.filed).toHaveLength(1)
    expect(soylent.plan?.filed).toHaveLength(1)
    expect(runs()).toEqual([])

    if (umbrella.entityId === null) throw new Error('row wrote no record')
    await Effect.runPromise(
      tagIntoSpaceProgram({
        entityId: umbrella.entityId,
        spaceId: await spaceId('Aerospace'),
        actorId: ME,
      }),
    )
    expect(runs().map((e) => e.data.entityId)).toEqual([umbrella.entityId])
  })
})

describe('a deal CSV', () => {
  it("files each deal's company, including one the row creates, never the deal", async () => {
    const deals = await objectId('deals')
    const companyAttr = (
      await db
        .select({ id: attribute.id })
        .from(attribute)
        .where(
          and(eq(attribute.objectId, deals), eq(attribute.slug, 'company')),
        )
    ).at(0)
    if (!companyAttr) throw new Error('deals.company missing')
    const known = await resolveEntity({
      kind: 'company',
      name: 'Known Co',
      keys: { domain: 'known.co' },
      source: { class: 'manual' },
    })
    const batchId = await plannedBatch(
      ['Name', 'Company', 'Sector'],
      [
        ['Seed round', 'Known Co', 'Fintech'],
        ['Series A', 'Brand New Co', 'Cooling'],
      ],
      deals,
      [
        {
          column: 1,
          target: {
            target: 'attribute',
            attributeId: companyAttr.id,
            createMissing: true,
          },
        },
      ],
    )
    const run = await commit(batchId)
    expect(run.failed).toBe(0)
    const [seed, seriesA] = await rowsOf(batchId)
    if (!seed.entityId || !seriesA.entityId) throw new Error('no deal')
    expect(await filedIn(seed.entityId)).toEqual([])
    expect(await filedIn(seriesA.entityId)).toEqual([])
    expect(await filedIn(known.entityId)).toEqual(['Fintech'])
    const created = Object.values(seriesA.plan?.alsoCreated ?? {}).at(0)
    if (!created) throw new Error('the company was not created')
    expect(await filedIn(created)).toEqual(['Cooling'])
    expect(seriesA.plan?.filed).toEqual([
      { entityId: created, spaceId: await spaceId('Cooling') },
    ])
  })
})

describe("the batch report's counts", () => {
  it('count no adjacent filing as standing', async () => {
    const fintech = await spaceId('Fintech')
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Sector'],
      companySheet('adjacent'),
      await objectId('companies'),
    )
    await commit(batchId)
    const standing = async () =>
      (
        await Effect.runPromise(
          loadImportReceiptProgram({ batchId, filter: 'all' }),
        )
      )?.spaces.find((s) => s.id === fintech)
    expect(await standing()).toMatchObject({ count: 2, standing: 2 })
    const [acme] = await rowsOf(batchId)
    if (!acme.entityId) throw new Error('no record')
    await db
      .update(entitySpace)
      .set({ strength: 'adjacent' })
      .where(
        and(
          eq(entitySpace.entityId, acme.entityId),
          eq(entitySpace.spaceId, fintech),
        ),
      )
    expect(await standing()).toMatchObject({ count: 2, standing: 1 })
  })
})

describe('Remove these filings', () => {
  it("removes exactly the batch's own filings in one space, once", async () => {
    const fintech = await spaceId('Fintech')
    const handFiled = await resolveEntity({
      kind: 'company',
      name: 'Filed By Hand',
      keys: { domain: 'by-hand.com' },
      source: { class: 'manual' },
    })
    await db.transaction((tx) =>
      tagByHand(tx, {
        entityId: handFiled.entityId,
        spaceId: fintech,
        actorId: ME,
      }),
    )
    const batchId = await plannedBatch(
      ['Name', 'Domain', 'Sector'],
      companySheet('two'),
      await objectId('companies'),
    )
    await commit(batchId)
    const [acme, globex] = await rowsOf(batchId)
    if (!acme.entityId || !globex.entityId) throw new Error('no record')

    // Through the held verb, as the hold runs it once its Undo window ends.
    const outcome = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'remove-import-filings', batchId, spaceId: fintech },
        { id: ME, admin: false },
      ),
    )
    expect(outcome).toEqual({ ok: true, already: false })
    expect(await filedIn(acme.entityId)).toEqual([])
    // Another space's filing, and a filing the batch never made, stay.
    expect(await filedIn(globex.entityId)).toEqual(['Cooling'])
    expect(await filedIn(handFiled.entityId)).toEqual(['Fintech'])

    const receipt = await Effect.runPromise(
      loadImportReceiptProgram({ batchId, filter: 'all' }),
    )
    expect(receipt?.spaces.find((s) => s.id === fintech)).toMatchObject({
      count: 2,
      standing: 0,
    })
    expect(
      await Effect.runPromise(
        removeImportFilingsProgram({ batchId, spaceId: fintech, actorId: ME }),
      ),
    ).toEqual({ removed: 0 })
  })
})
