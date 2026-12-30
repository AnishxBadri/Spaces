import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { asc, eq, inArray, isNotNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  aiRun,
  credential,
  entity,
  entitySpace,
  importBatch,
  importRow,
  objectDef,
  space,
  suggestion,
} from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { storeCredential } from '@spaces/core/writes/vault'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { enqueued } from '#/test/queue-stub'
import { setAiRouteProgram } from '#/lib/ai/route'
import { createSpaceRow } from '#/lib/server/shared'
import { placeCompanyProgram } from '#/lib/spaces/place'
import { pinPlacementProgram } from '#/lib/spaces/placement'
import { runHeldDecisionProgram } from '#/lib/inbox/held-commit'
import { beginImportMappingProgram } from './mapping'
import { planImportProgram } from './plan'
import { commitImportProgram, loadImportReceiptProgram } from './commit'
import { removeImportFilingsProgram } from './filings'
import {
  loadImportPlacementProgram,
  pressImportPlacementProgram,
} from './place-batch'

/**
 * An import's `Place n companies` end to end: a label mapped on the mapping
 * screen files its companies as the importer's pins at commit; the rest are
 * offered, sent to the filing chain under the batch, counted by how each
 * ended, and taken back by `Remove these filings`. The model is the AI SDK's
 * mock answering from the question it is handed; the route, the chain, the
 * run log and the rows are real. The starter taxonomy is seeded: Fintech,
 * Data centers › Cooling, Aerospace › In-space manufacturing.
 */

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const ME = FIXTURE_ACTOR.id

type Strength = 'does' | 'adjacent' | 'no'

/**
 * A classify model: a walk level is answered with `target` when the question
 * names one of `fits`, and the one decision `does` for those, `no` else.
 */
function placer(target: string, fits: ReadonlyArray<string>) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-placer',
    doGenerate: (options) => {
      const asked = JSON.stringify(
        options.prompt.filter((m) => m.role === 'user'),
      )
      const fit = fits.some((name) => asked.includes(name))
      const strength: Strength = fit ? 'does' : 'no'
      const answer = asked.includes('Where does')
        ? { answers: [{ n: 1, pick: strength }] }
        : {
            picks:
              fit && asked.includes(target)
                ? [{ pick: target, confidence: 0.9 }]
                : [],
            reason: 'From the description.',
          }
      return Promise.resolve({
        content: [{ type: 'text', text: JSON.stringify(answer) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 40,
            noCache: 40,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      })
    },
  })
}

async function routeClassify() {
  await storeCredential({
    scope: 'workspace',
    provider: 'anthropic',
    kind: 'llm',
    secret: 'sk-ant-test-import-place',
    meta: {},
    createdBy: ME,
  })
  await Effect.runPromise(
    setAiRouteProgram({
      lane: 'classify',
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )
}

async function companiesId(): Promise<string> {
  const row = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!row) throw new Error('companies missing')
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

/** A company batch mapped by the auto-guess, planned and committed. */
async function committedBatch(rows: Array<Array<string>>): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'f'.repeat(64),
        filename: 'pipeline.csv',
        sizeBytes: 100,
        sheet: 'pipeline',
        sheets: ['pipeline'],
        headerRow: 0,
        header: ['Name', 'Domain', 'Sector', 'Description'],
        mode: 'records',
        targetObjectId: await companiesId(),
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
  await Effect.runPromise(planImportProgram(inserted.id))
  await Effect.runPromise(
    commitImportProgram({
      batchId: inserted.id,
      userId: ME,
      onlyFailed: false,
    }),
  )
  return inserted.id
}

/** Each landed row's company, by row number. */
async function landed(batchId: string): Promise<Array<string>> {
  const rows = await db
    .select({ entityId: importRow.entityId })
    .from(importRow)
    .where(eq(importRow.batchId, batchId))
    .orderBy(asc(importRow.rowNum))
  return rows.map((r) => {
    if (r.entityId === null) throw new Error('a row did not land')
    return r.entityId
  })
}

/** The `entity.place` jobs queued, of everything a commit queues. */
const placeJobs = () => enqueued.filter((j) => j.name === QUEUES.placeEntity)

const placement = (batchId: string) =>
  Effect.runPromise(loadImportPlacementProgram(batchId, ME))

/** Each queued `entity.place`, run as the worker's job body would run it. */
async function work(model: MockLanguageModelV4) {
  for (const job of enqueued) {
    if (job.name !== QUEUES.placeEntity) continue
    await Effect.runPromise(
      placeCompanyProgram({
        companyId: String(job.data.entityId),
        memberId: String(job.data.userId),
        batchId: String(job.data.batchId),
        model,
      }),
    )
  }
  enqueued.length = 0
}

const filingsOf = (ids: ReadonlyArray<string>) =>
  db
    .select({
      entityId: entitySpace.entityId,
      spaceId: entitySpace.spaceId,
      source: entitySpace.source,
      createdBy: entitySpace.createdBy,
      reason: entitySpace.reason,
    })
    .from(entitySpace)
    .where(inArray(entitySpace.entityId, [...ids]))

const rowsIn = async (
  batchId: string,
  filter: 'placed' | 'no_match' | 'no_material',
) =>
  (
    await Effect.runPromise(loadImportReceiptProgram({ batchId, filter }))
  )?.rows.map((r) => r.rowNum)

beforeEach(async () => {
  enqueued.length = 0
  await db.delete(aiRoute).where(isNotNull(aiRoute.id))
  await db.delete(credential).where(isNotNull(credential.id))
})

describe('an import with a mapped and an unmapped label', () => {
  it('pins the mapped label at commit, offers the rest, places them with no card, and counts them', async () => {
    await routeClassify()
    const orbital = await createSpaceRow('Orbital logistics', null, ME)
    const fintech = await spaceId('Fintech')
    const batchId = await committedBatch([
      ['Ledgerline', 'ledgerline.test', 'Fintech', 'Payment rails for clinics'],
      ['Orbweave', 'orbweave.test', 'Mars', 'Builds orbital transfer tugs'],
      ['Tugline', 'tugline.test', 'Mars', 'Refuels satellites in orbit'],
      ['Quietdesk', 'quietdesk.test', 'Mars', 'Sells office chairs'],
      ['Bareco', '', '', ''],
    ])
    const [ledger, orb, tug, quiet, bare] = await landed(batchId)

    // The mapped label filed at commit, as the importer's pin.
    expect(await filingsOf([ledger, orb, tug, quiet, bare])).toEqual([
      {
        entityId: ledger,
        spaceId: fintech,
        source: 'manual',
        createdBy: ME,
        reason: null,
      },
    ])
    // The rest are offered; nothing is queued before the press. Three have
    // something to read, and with no embedding model each costs a decision
    // and one walk call per level of the tree, two deep.
    expect(await placement(batchId)).toEqual({
      left: 4,
      calls: 9,
      placed: 0,
      noMatch: 0,
      noMaterial: 0,
      placing: 0,
    })
    expect(placeJobs()).toEqual([])

    const pressed = await Effect.runPromise(
      pressImportPlacementProgram(batchId, ME),
    )
    expect(pressed).toEqual({
      status: 'queued',
      queued: 4,
      skipped: 0,
      running: 0,
    })
    expect(
      placeJobs()
        .map((j) => j.data.entityId)
        .sort(),
    ).toEqual([orb, tug, quiet, bare].sort())
    expect(placeJobs().every((j) => j.data.batchId === batchId)).toBe(true)
    // The space question's job is never sent for an imported company.
    expect(enqueued.some((j) => j.name === QUEUES.suggestSpaces)).toBe(false)

    await work(placer(orbital, ['Orbweave', 'Tugline']))

    // Placed as the app's rows, each reason naming the batch; no Review card.
    const placed = (await filingsOf([orb, tug, quiet, bare])).map((f) => ({
      entityId: f.entityId,
      spaceId: f.spaceId,
      source: f.source,
      createdBy: f.createdBy,
      batchId: f.reason?.batchId,
    }))
    expect(placed.sort((a, b) => (a.entityId < b.entityId ? -1 : 1))).toEqual(
      [orb, tug].sort().map((entityId) => ({
        entityId,
        spaceId: orbital,
        source: 'ai',
        createdBy: null,
        batchId,
      })),
    )
    expect(
      await db
        .select({ id: suggestion.id })
        .from(suggestion)
        .where(inArray(suggestion.entityId, [orb, tug, quiet, bare])),
    ).toEqual([])

    // The three counts add up to the companies sent; nothing is left to offer.
    const after = await placement(batchId)
    expect(after).toEqual({
      left: 0,
      calls: 0,
      placed: 2,
      noMatch: 1,
      noMaterial: 1,
      placing: 0,
    })
    expect(
      (after?.placed ?? 0) + (after?.noMatch ?? 0) + (after?.noMaterial ?? 0),
    ).toBe(4)
    expect(
      (await Effect.runPromise(pressImportPlacementProgram(batchId, ME)))
        .status,
    ).toBe('refused')

    // Each count opens its own rows.
    expect(await rowsIn(batchId, 'placed')).toEqual([2, 3])
    expect(await rowsIn(batchId, 'no_match')).toEqual([4])
    expect(await rowsIn(batchId, 'no_material')).toEqual([5])

    // The report lists the space the run placed into beside the pinned one.
    const spaces = (
      await Effect.runPromise(
        loadImportReceiptProgram({ batchId, filter: 'all' }),
      )
    )?.spaces
    expect(spaces?.find((s) => s.id === orbital)).toMatchObject({
      count: 0,
      standing: 0,
      placed: 2,
    })
    expect(spaces?.find((s) => s.id === fintech)).toMatchObject({
      count: 1,
      standing: 1,
      placed: 0,
    })
  })

  it('a company imported with only a name had nothing to read, and makes no call', async () => {
    await routeClassify()
    const batchId = await committedBatch([['Nameonlyco', '', '', '']])
    const [bare] = await landed(batchId)
    expect(await placement(batchId)).toMatchObject({ left: 1, calls: 0 })
    await Effect.runPromise(pressImportPlacementProgram(batchId, ME))
    const silent = placer('none', [])
    await work(silent)
    expect(silent.doGenerateCalls).toHaveLength(0)
    expect(await placement(batchId)).toEqual({
      left: 0,
      calls: 0,
      placed: 0,
      noMatch: 0,
      noMaterial: 1,
      placing: 0,
    })
    // Its run is recorded under the batch all the same.
    expect(
      (
        await db
          .select({ status: aiRun.status })
          .from(aiRun)
          .where(eq(aiRun.entityId, bare))
      ).map((r) => r.status),
    ).toEqual(['done'])
  })

  it('offers nothing with no model routed to classify', async () => {
    const batchId = await committedBatch([
      ['Unroutedco', 'unrouted.test', 'Mars', 'Makes rivets'],
    ])
    expect(await placement(batchId)).toBeNull()
    expect(
      (await Effect.runPromise(pressImportPlacementProgram(batchId, ME)))
        .status,
    ).toBe('refused')
    expect(placeJobs()).toEqual([])
  })
})

describe('Remove these filings', () => {
  it('takes back the rows the batch’s run placed, and no pin', async () => {
    await routeClassify()
    const orbital = await createSpaceRow('Orbital refuelling', null, ME)
    const fintech = await spaceId('Fintech')
    const batchId = await committedBatch([
      ['Paycove', 'paycove.test', 'Fintech', 'Card issuing for clinics'],
      ['Fuelorb', 'fuelorb.test', 'Mars', 'Refuels satellites'],
      ['Kepttug', 'kepttug.test', 'Mars', 'Tows satellites to new orbits'],
    ])
    const [pay, fuel, kept] = await landed(batchId)
    // A company filed in the space by hand before the import.
    const byHand = (
      await db
        .insert(entity)
        .values({ kind: 'company', canonicalName: 'Handfiled' })
        .returning({ id: entity.id })
    ).at(0)?.id
    if (byHand === undefined) throw new Error('insert returned nothing')
    await db.insert(entitySpace).values({
      entityId: byHand,
      spaceId: orbital,
      source: 'manual',
      createdBy: ME,
    })
    await Effect.runPromise(pressImportPlacementProgram(batchId, ME))
    await work(placer(orbital, ['Fuelorb', 'Kepttug']))
    // A person keeps one placement: it is their pin now.
    await Effect.runPromise(
      pinPlacementProgram({ entityId: kept, spaceId: orbital, actorId: ME }),
    )

    const outcome = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'remove-import-filings', batchId, spaceId: orbital },
        { id: ME, admin: false },
      ),
    )
    expect(outcome).toEqual({ ok: true, already: false })
    const left = await db
      .select({ entityId: entitySpace.entityId, source: entitySpace.source })
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, orbital))
    expect(left.map((f) => f.entityId).sort()).toEqual([kept, byHand].sort())
    expect(left.every((f) => f.source === 'manual')).toBe(true)
    // The other space's pin from the commit is its own line's to remove.
    expect(
      await db
        .select({ spaceId: entitySpace.spaceId })
        .from(entitySpace)
        .where(eq(entitySpace.entityId, pay)),
    ).toEqual([{ spaceId: fintech }])
    expect(
      await db
        .select({ spaceId: entitySpace.spaceId })
        .from(entitySpace)
        .where(eq(entitySpace.entityId, fuel)),
    ).toEqual([])
    expect(
      await Effect.runPromise(
        removeImportFilingsProgram({ batchId, spaceId: orbital, actorId: ME }),
      ),
    ).toEqual({ removed: 0 })

    // Fintech's line takes back the commit's pin, as before.
    expect(
      await Effect.runPromise(
        removeImportFilingsProgram({ batchId, spaceId: fintech, actorId: ME }),
      ),
    ).toEqual({ removed: 1 })
    expect(
      await db
        .select({ spaceId: entitySpace.spaceId })
        .from(entitySpace)
        .where(eq(entitySpace.entityId, pay)),
    ).toEqual([])
  })
})
