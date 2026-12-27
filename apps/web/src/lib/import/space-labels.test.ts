import { Effect } from 'effect'
import { MockLanguageModelV4 } from 'ai/test'
import { asc, eq, sql } from 'drizzle-orm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRoute,
  entity,
  entitySpace,
  importBatch,
  importRow,
  objectDef,
  space,
} from '@spaces/db/schema'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { setAiRouteProgram } from '#/lib/ai/route'
import {
  beginImportMappingProgram,
  loadImportMappingProgram,
  mapImportColumnProgram,
  pickImportSpaceLabelProgram,
} from './mapping'
import { createImportLabelSpaceProgram } from './label-space'
import { labelPicksProgram } from './label-picks'
import { planImportProgram, reopenImportMappingProgram } from './plan'
import { commitImportProgram } from './commit'
import { discardImportBatchProgram } from './stage'
import type { LabelAsker } from './mapping'

/**
 * The label panel: every label of a Spaces column listed with its count,
 * each mapped once by hand, by `Create space…` or by the AI's confident
 * pick, and the commit filing through the map. The starter taxonomy is
 * seeded: Fintech, Data centers › Cooling, Aerospace › In-space
 * manufacturing. The model is a stub; nothing reaches a network.
 */

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const ME = FIXTURE_ACTOR.id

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

/** A staged company batch on the mapping step: column 2 is `Sector`. */
async function stagedBatch(
  rows: Array<Array<string>>,
  asker: LabelAsker | null = null,
): Promise<string> {
  const inserted = (
    await db
      .insert(importBatch)
      .values({
        blobSha: 'e'.repeat(64),
        filename: 'sectors.csv',
        sizeBytes: 100,
        sheet: 'sectors',
        sheets: ['sectors'],
        headerRow: 0,
        header: ['Name', 'Domain', 'Sector'],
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
  await Effect.runPromise(beginImportMappingProgram(inserted.id, asker))
  return inserted.id
}

const view = async (batchId: string) => {
  const v = await Effect.runPromise(loadImportMappingProgram(batchId))
  if (!v) throw new Error('no mapping step')
  return v
}

const pick = (batchId: string, label: string, to: string | null) =>
  Effect.runPromise(
    pickImportSpaceLabelProgram({ batchId, column: 2, label, spaceId: to }),
  )

const plannedAndCommitted = async (batchId: string) => {
  await Effect.runPromise(planImportProgram(batchId))
  return Effect.runPromise(
    commitImportProgram({ batchId, userId: ME, onlyFailed: false }),
  )
}

const rowsOf = (batchId: string) =>
  db
    .select({
      rowNum: importRow.rowNum,
      entityId: importRow.entityId,
      plan: importRow.plan,
      error: importRow.error,
    })
    .from(importRow)
    .where(eq(importRow.batchId, batchId))
    .orderBy(asc(importRow.rowNum))

async function filedIn(entityId: string): Promise<Array<string>> {
  const rows = await db
    .select({ name: entity.canonicalName })
    .from(entitySpace)
    .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
    .where(eq(entitySpace.entityId, entityId))
  return rows.map((r) => r.name).sort()
}

const routeClassify = () =>
  Effect.runPromise(
    setAiRouteProgram({
      lane: 'classify',
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )

/** A model answering `answer` as JSON, keeping every prompt it was sent. */
function stubModel(answer: (prompt: string) => unknown) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: async (options) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(answer(JSON.stringify(options.prompt))),
        },
      ],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: 10,
          noCache: 10,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    }),
  })
}

/** The number the prompt gave `label` (`3. fin-tech`). */
function numberOf(prompt: string, label: string): number {
  const at = new RegExp(`(\\d+)\\. ${label}(?:\\\\n|")`).exec(prompt)
  if (!at) throw new Error(`${label} not asked`)
  return Number(at[1])
}

describe('the panel lists every label', () => {
  it('three hundred distinct labels, each with its rows, most rows first', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => [
      `Co ${String(i)}`,
      `co-${String(i)}.com`,
      i < 3 ? 'Fintech' : `Label ${String(i)}`,
    ])
    const batchId = await stagedBatch(rows)
    const v = await view(batchId)
    const labels = v.columns[2].spaceLabels
    expect(labels).toHaveLength(298)
    expect(labels?.at(0)).toEqual({
      key: 'fintech',
      label: 'Fintech',
      rows: 3,
      spaceId: await spaceId('Fintech'),
      proposed: null,
    })
    expect(labels?.at(-1)).toEqual({
      key: 'label 299',
      label: 'Label 299',
      rows: 1,
      spaceId: null,
      proposed: null,
    })
    // The picker offers every live space by its path.
    expect(v.spaces.map((s) => s.path)).toContain('Data centers › Cooling')
    expect(v.columns[0].spaceLabels).toBeNull()
  })
})

describe('labels mapped by hand', () => {
  it('three spellings to one space file all their rows there; a label left alone files nothing', async () => {
    const fintech = await spaceId('Fintech')
    const batchId = await stagedBatch([
      ['Alpha', 'alpha.com', 'Fintech'],
      ['Beta', 'beta.com', 'fin-tech'],
      ['Gamma', 'gamma.com', 'Financial services'],
      ['Delta', 'delta.com', 'FIN-TECH'],
      ['Omega', 'omega.com', 'Underwater basket weaving'],
    ])
    await pick(batchId, 'fin-tech', fintech)
    await pick(batchId, 'Financial services', fintech)
    const v = await view(batchId)
    expect(
      v.columns[2].spaceLabels?.map((l) => [l.label, l.rows, l.spaceId]),
    ).toEqual([
      ['fin-tech', 2, fintech],
      ['Fintech', 1, fintech],
      ['Financial services', 1, fintech],
      ['Underwater basket weaving', 1, null],
    ])

    const run = await plannedAndCommitted(batchId)
    expect(run.written).toBe(5)
    const rows = await rowsOf(batchId)
    for (const r of rows.slice(0, 4)) {
      if (!r.entityId) throw new Error(`row ${String(r.rowNum)} did not land`)
      expect(await filedIn(r.entityId)).toEqual(['Fintech'])
    }
    const omega = rows[4]
    if (!omega.entityId) throw new Error('the unmapped row did not land')
    expect(omega.error).toBeNull()
    expect(await filedIn(omega.entityId)).toEqual([])
    expect(omega.plan?.unmappedLabels).toEqual(['underwater basket weaving'])
  })

  it('refuses a label the column does not hold, and a column not mapped to Spaces', async () => {
    const batchId = await stagedBatch([['Alpha', 'alpha.com', 'Fintech']])
    const refused = await Effect.runPromise(
      Effect.flip(
        pickImportSpaceLabelProgram({
          batchId,
          column: 2,
          label: 'Robotics',
          spaceId: null,
        }),
      ),
    )
    expect(refused._tag).toBe('ImportRefused')
    const notSpaces = await Effect.runPromise(
      Effect.flip(
        pickImportSpaceLabelProgram({
          batchId,
          column: 1,
          label: 'Fintech',
          spaceId: null,
        }),
      ),
    )
    expect(notSpaces._tag).toBe('ImportRefused')
  })

  it('reopening a staged batch shows the map as it was left', async () => {
    const fintech = await spaceId('Fintech')
    const batchId = await stagedBatch([
      ['Alpha', 'alpha.com', 'fin-tech'],
      ['Beta', 'beta.com', 'Fintech'],
    ])
    await pick(batchId, 'fin-tech', fintech)
    await pick(batchId, 'Fintech', null)
    const before = (await view(batchId)).columns[2].spaceLabels
    await Effect.runPromise(planImportProgram(batchId))
    await Effect.runPromise(reopenImportMappingProgram(batchId))
    await Effect.runPromise(beginImportMappingProgram(batchId))
    expect((await view(batchId)).columns[2].spaceLabels).toEqual(before)
    expect(before?.map((l) => l.spaceId)).toEqual([fintech, null])
  })
})

describe('Create space…', () => {
  it('makes the space at once, at the top, picked for the label, and it outlives the batch', async () => {
    const batchId = await stagedBatch([
      ['Alpha', 'alpha.com', 'Quantum'],
      ['Beta', 'beta.com', 'quantum'],
    ])
    const { spaceId: created } = await Effect.runPromise(
      createImportLabelSpaceProgram({
        batchId,
        column: 2,
        label: 'Quantum',
        name: 'Quantum computing',
        userId: ME,
      }),
    )
    const row = (
      await db
        .select({
          name: entity.canonicalName,
          parentId: space.parentId,
          createdBy: entity.createdBy,
          sourceClass: entity.sourceClass,
        })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId))
        .where(eq(space.entityId, created))
    ).at(0)
    expect(row).toEqual({
      name: 'Quantum computing',
      parentId: null,
      createdBy: ME,
      sourceClass: 'manual',
    })
    const v = await view(batchId)
    expect(v.columns[2].spaceLabels?.at(0)?.spaceId).toBe(created)
    expect(v.spaces.map((s) => s.id)).toContain(created)

    await Effect.runPromise(discardImportBatchProgram(batchId))
    const still = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from space where entity_id = ${created}`,
    )
    expect(still.rows[0].n).toBe(1)
  })

  it('makes no space for a label the column does not hold', async () => {
    const batchId = await stagedBatch([['Alpha', 'alpha.com', 'Quantum']])
    const before = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from space`,
    )
    const refused = await Effect.runPromise(
      Effect.flip(
        createImportLabelSpaceProgram({
          batchId,
          column: 2,
          label: 'Robotics',
          name: 'Robotics',
          userId: ME,
        }),
      ),
    )
    expect(refused._tag).toBe('ImportRefused')
    const after = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from space`,
    )
    expect(after.rows[0].n).toBe(before.rows[0].n)
  })
})

describe('the AI’s picks', () => {
  it('arrive marked, a changed pick loses the mark, and the committed batch records the rest', async () => {
    await routeClassify()
    const fintech = await spaceId('Fintech')
    const cooling = await spaceId('Cooling')
    const model = stubModel((prompt) => ({
      labels: [
        {
          n: numberOf(prompt, 'fin-tech'),
          spaceId: fintech,
          confidence: 0.93,
        },
        {
          n: numberOf(prompt, 'Chillers'),
          spaceId: cooling,
          confidence: 0.86,
        },
        // Below the bar: not picked.
        {
          n: numberOf(prompt, 'Rockets'),
          spaceId: fintech,
          confidence: 0.4,
        },
        { n: numberOf(prompt, 'Knitting'), spaceId: 'none', confidence: 0.9 },
      ],
    }))
    const batchId = await stagedBatch(
      [
        ['Alpha', 'alpha.com', 'Fintech'],
        ['Beta', 'beta.com', 'fin-tech'],
        ['Gamma', 'gamma.com', 'Chillers'],
        ['Delta', 'delta.com', 'Rockets'],
        ['Omega', 'omega.com', 'Knitting'],
      ],
      { userId: ME, model },
    )
    // One call, over the labels that matched nothing.
    expect(model.doGenerateCalls).toHaveLength(1)
    const prompt = JSON.stringify(model.doGenerateCalls[0].prompt)
    expect(prompt).not.toMatch(/\d+\. Fintech/)

    const marks = (await view(batchId)).columns[2].spaceLabels?.map((l) => [
      l.label,
      l.spaceId,
      l.proposed,
    ])
    expect(marks).toEqual([
      ['Fintech', fintech, null],
      ['fin-tech', fintech, 0.93],
      ['Chillers', cooling, 0.86],
      ['Rockets', null, null],
      ['Knitting', null, null],
    ])

    // Changed by hand: the mark goes, even back to the same answer.
    await pick(batchId, 'Chillers', cooling)
    const after = (await view(batchId)).columns[2].spaceLabels
    expect(after?.find((l) => l.key === 'chillers')?.proposed).toBeNull()

    await plannedAndCommitted(batchId)
    const batch = (
      await db.select().from(importBatch).where(eq(importBatch.id, batchId))
    ).at(0)
    expect(batch?.status).toBe('committed')
    expect(batch?.mapping?.at(2)).toEqual({
      target: 'spaces',
      labels: {
        fintech,
        'fin-tech': fintech,
        chillers: cooling,
        rockets: null,
        knitting: null,
      },
      proposed: { 'fin-tech': 0.93 },
    })
    const beta = (await rowsOf(batchId))[1]
    if (!beta.entityId) throw new Error('beta did not land')
    expect(await filedIn(beta.entityId)).toEqual(['Fintech'])
  })

  it('choosing the target by hand asks too', async () => {
    await routeClassify()
    const fintech = await spaceId('Fintech')
    const model = stubModel((prompt) => ({
      labels: [
        { n: numberOf(prompt, 'fin-tech'), spaceId: fintech, confidence: 0.9 },
      ],
    }))
    const batchId = await stagedBatch([['Alpha', 'alpha.com', 'fin-tech']])
    await Effect.runPromise(
      mapImportColumnProgram({
        batchId,
        column: 2,
        target: { target: 'spaces', labels: {} },
        asker: { userId: ME, model },
      }),
    )
    expect(model.doGenerateCalls).toHaveLength(1)
    expect((await view(batchId)).columns[2].spaceLabels?.at(0)).toMatchObject({
      spaceId: fintech,
      proposed: 0.9,
    })
  })

  it('with no route for the lane, there are no picks and nothing fails', async () => {
    // Isolation is per file: an earlier test's route goes first.
    await db.delete(aiRoute).where(eq(aiRoute.lane, 'classify'))
    const model = stubModel(() => ({ labels: [] }))
    const batchId = await stagedBatch([['Alpha', 'alpha.com', 'fin-tech']], {
      userId: ME,
      model,
    })
    expect(model.doGenerateCalls).toHaveLength(0)
    expect((await view(batchId)).columns[2].spaceLabels?.at(0)).toMatchObject({
      spaceId: null,
      proposed: null,
    })
  })

  it('shows the map by path and criteria, leaving a sensitive space and its subtree out', async () => {
    await routeClassify()
    const aerospace = await spaceId('Aerospace')
    const cooling = await spaceId('Cooling')
    await db
      .update(entity)
      .set({ sensitive: true })
      .where(eq(entity.id, aerospace))
    const model = stubModel(() => ({
      labels: [
        // A space off the map is never picked.
        { n: 1, spaceId: aerospace, confidence: 0.99 },
        { n: 2, spaceId: cooling, confidence: 0.99 },
      ],
    }))
    const picks = await Effect.runPromise(
      labelPicksProgram({
        labels: [
          { key: 'rockets', label: 'Rockets', rows: 1 },
          { key: 'chillers', label: 'Chillers', rows: 1 },
        ],
        userId: ME,
        model,
      }),
    )
    expect(picks).toEqual({ chillers: { spaceId: cooling, confidence: 0.99 } })
    const prompt = JSON.stringify(model.doGenerateCalls[0].prompt)
    expect(prompt).toContain(`${cooling} — Data centers / Cooling`)
    expect(prompt).not.toContain('Aerospace')
    expect(prompt).not.toContain('In-space manufacturing')
  })
})

describe('a space whose name holds a comma', () => {
  it('is one label in the panel, found by the head count, and filed at commit', async () => {
    const fintech = await spaceId('Fintech')
    await db
      .update(entity)
      .set({ canonicalName: 'Food, Beverage' })
      .where(eq(entity.id, fintech))
    // The seed is laid once a file: the name goes back for the tests after.
    onTestFinished(async () => {
      await db
        .update(entity)
        .set({ canonicalName: 'Fintech' })
        .where(eq(entity.id, fintech))
    })
    const batchId = await stagedBatch([
      ['Alpha', 'alpha.com', 'Food, Beverage'],
      ['Bravo', 'bravo.com', 'food, beverage'],
    ])
    const column = (await view(batchId)).columns[2]
    expect(column.spaceLabels).toEqual([
      {
        key: 'food, beverage',
        label: 'Food, Beverage',
        rows: 2,
        spaceId: fintech,
        proposed: null,
      },
    ])
    expect([column.parsed, column.total]).toEqual([2, 2])
    await plannedAndCommitted(batchId)
    for (const r of await rowsOf(batchId)) {
      if (r.entityId === null) throw new Error('row did not land')
      expect(await filedIn(r.entityId)).toEqual(['Food, Beverage'])
    }
  })
})

describe('two mapping writes at once', () => {
  /**
   * Runs `writes` while another session holds the batch's row lock, and lets
   * go only once every one of them is waiting on it — so each has read
   * whatever it reads without the lock before any of them writes.
   */
  async function whileBatchIsHeld(
    batchId: string,
    writes: Array<() => Promise<unknown>>,
  ): Promise<void> {
    let started: Array<Promise<unknown>> = []
    await db.transaction(async (tx) => {
      await tx
        .select({ id: importBatch.id })
        .from(importBatch)
        .where(eq(importBatch.id, batchId))
        .for('update')
      started = writes.map((w) => w())
      // A write that fails before it reaches the lock ends the wait.
      let failure: unknown = null
      for (const write of started)
        write.catch((cause: unknown) => {
          failure = cause ?? new Error('a write failed')
        })
      for (;;) {
        if (failure !== null) throw failure
        // Asked on another session: this one's view of the activity is
        // fixed at its first look.
        const waiting = await db.execute<{ n: number }>(sql`
          select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`)
        if ((waiting.rows.at(0)?.n ?? 0) >= writes.length) break
        await new Promise((r) => setTimeout(r, 5))
      }
    })
    await Promise.all(started)
  }

  it('keeps both labels when two are picked together', async () => {
    const batchId = await stagedBatch([
      ['Alpha', 'alpha.com', 'Robotics'],
      ['Bravo', 'bravo.com', 'Biotech'],
    ])
    const fintech = await spaceId('Fintech')
    const cooling = await spaceId('Cooling')
    await whileBatchIsHeld(batchId, [
      () => pick(batchId, 'Robotics', fintech),
      () => pick(batchId, 'Biotech', cooling),
    ])
    const labels = (await view(batchId)).columns[2].spaceLabels ?? []
    expect(Object.fromEntries(labels.map((l) => [l.key, l.spaceId]))).toEqual({
      robotics: fintech,
      biotech: cooling,
    })
  })

  it('keeps both columns when two are mapped together', async () => {
    const batchId = await stagedBatch([['Alpha', 'alpha.com', 'Robotics']])
    await whileBatchIsHeld(batchId, [
      () =>
        Effect.runPromise(
          mapImportColumnProgram({
            batchId,
            column: 1,
            target: { target: 'ignore' },
          }),
        ),
      () =>
        Effect.runPromise(
          mapImportColumnProgram({
            batchId,
            column: 2,
            target: { target: 'ignore' },
          }),
        ),
    ])
    const mapping = (await view(batchId)).mapping
    expect(mapping.map((t) => t.target)).toEqual(['name', 'ignore', 'ignore'])
  })
})
