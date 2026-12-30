import { Effect } from 'effect'
import { and, asc, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { chunk, company, entity, workspace } from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import {
  archiveSpaceProgram,
  moveSpaceProgram,
  restoreSpaceProgram,
  setSpaceCriteriaProgram,
} from '@spaces/core/writes/entities/space'
import { fileByPerson, placeByApp } from '@spaces/core/writes/filings/write'
import { createSpaceRow } from '#/lib/server/shared'
import { embedSourceProgram } from '#/lib/ai/embed-source'
import { enqueueSourceEmbed } from '#/lib/ai/enqueue-embed'
import { setPlacementExampleProgram } from './placement'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import {
  enqueueMissingFingerprintsProgram,
  fingerprintText,
  spaceFingerprintProgram,
} from './fingerprint'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A space's fingerprint: what its text holds, and which writes rebuild it.
 * The embed job runs as the worker runs it, with no pin, so the chunks
 * carry text and no vectors: what is checked here is the text and which
 * space's rows were rewritten.
 */

const me = FIXTURE_ACTOR.id

async function aCompany(name: string, description?: string) {
  const row = (
    await db
      .insert(entity)
      .values({
        kind: 'company',
        canonicalName: name,
        createdBy: me,
        values: description === undefined ? {} : { description },
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

const pin = (entityId: string, spaceId: string) =>
  db.transaction((tx) => fileByPerson(tx, { entityId, spaceId, createdBy: me }))

const place = (entityId: string, spaceId: string) =>
  db.transaction((tx) =>
    placeByApp(tx, {
      entityId,
      spaceId,
      strength: 'does',
      reason: { model: 'stand-in' },
      reasonExampleId: null,
      confidence: null,
    }),
  )

const runJob = (spaceId: string) =>
  Effect.runPromise(embedSourceProgram(spaceSource(spaceId)))

const text = (spaceId: string) =>
  Effect.runPromise(spaceFingerprintProgram(spaceId))

const spaceChunks = (spaceId: string) =>
  db
    .select({ id: chunk.id, text: chunk.text })
    .from(chunk)
    .where(and(eq(chunk.entityId, spaceId), eq(chunk.sourceKind, 'space')))
    .orderBy(asc(chunk.idx))

async function queued() {
  const { enqueued } = await import('#/test/queue-stub')
  return enqueued.map((e) => e.data)
}

beforeEach(async () => {
  const { enqueued } = await import('#/test/queue-stub')
  enqueued.length = 0
  await db
    .insert(workspace)
    .values({ id: 1, name: 'Fund', settings: {} })
    .onConflictDoUpdate({ target: workspace.id, set: { settings: {} } })
})

describe('the fingerprint text', () => {
  it('is the path, the live criteria and each example with its description', async () => {
    const root = await createSpaceRow('Energy', null, me)
    const wind = await createSpaceRow('Wind', root, me)
    await Effect.runPromise(
      setSpaceCriteriaProgram(me, {
        id: wind,
        criteria: 'Makes turbines, not resellers',
      }),
    )
    const acme = await aCompany('Acme Wind', 'Offshore turbine maker')
    const other = await aCompany('Gale Co')
    await pin(acme, wind)
    await pin(other, wind)
    await Effect.runPromise(
      setPlacementExampleProgram({
        entityId: acme,
        spaceId: wind,
        actorId: me,
        isExample: true,
      }),
    )

    expect(await text(wind)).toBe(
      [
        'Energy / Wind',
        'Criteria: Makes turbines, not resellers',
        'Companies:',
        'Acme Wind: Offshore turbine maker',
      ].join('\n'),
    )
  })

  it('names the five most recently pinned companies when there are no examples, and never an app placement', async () => {
    const space = await createSpaceRow('Solar', null, me)
    const names = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']
    for (const name of names) await pin(await aCompany(name), space)
    await place(await aCompany('Placed by app'), space)

    expect(await text(space)).toBe(
      ['Solar', 'Companies:', 'P6', 'P5', 'P4', 'P3', 'P2'].join('\n'),
    )
  })

  it('reads empty once the space or an ancestor is archived, and null once gone', async () => {
    const root = await createSpaceRow('Archived root', null, me)
    const child = await createSpaceRow('Leaf', root, me)
    await Effect.runPromise(archiveSpaceProgram(me, root))
    expect(await text(child)).toBe('')
    expect(fingerprintText({ path: ['A'], criteria: ' ', companies: [] })).toBe(
      'A',
    )
  })
})

describe('what rebuilds a fingerprint', () => {
  it('a criteria change re-embeds that space and no other', async () => {
    const a = await createSpaceRow('Batteries', null, me)
    const b = await createSpaceRow('Hydrogen', null, me)
    await runJob(a)
    await runJob(b)
    const bBefore = await spaceChunks(b)

    const saved = await Effect.runPromise(
      setSpaceCriteriaProgram(me, { id: a, criteria: 'Cell chemistry' }),
    )
    expect(saved.reembed).toEqual([spaceSource(a)])
    for (const s of saved.reembed) await enqueueSourceEmbed(s)
    const { enqueued } = await import('#/test/queue-stub')
    expect(enqueued).toEqual([
      {
        name: QUEUES.embedSource,
        data: { entityId: a, sourceKind: 'space', sourceKey: '' },
        options: { singletonKey: `space::${a}` },
      },
    ])

    await runJob(a)
    expect((await spaceChunks(a)).map((c) => c.text)).toEqual([
      'Batteries\nCriteria: Cell chemistry',
    ])
    // The other space's rows are the very rows it had: never rewritten.
    expect(await spaceChunks(b)).toEqual(bBefore)

    // An unchanged save hands back nothing to rebuild.
    const again = await Effect.runPromise(
      setSpaceCriteriaProgram(me, { id: a, criteria: 'Cell chemistry' }),
    )
    expect(again.reembed).toEqual([])
  })

  it('an example set or cleared queues the space', async () => {
    const space = await createSpaceRow('Grid', null, me)
    const co = await aCompany('Gridco')
    await pin(co, space)
    for (const isExample of [true, false]) {
      const { enqueued } = await import('#/test/queue-stub')
      enqueued.length = 0
      await Effect.runPromise(
        setPlacementExampleProgram({
          entityId: co,
          spaceId: space,
          actorId: me,
          isExample,
        }),
      )
      expect(await queued()).toEqual([
        { entityId: space, sourceKind: 'space', sourceKey: '' },
      ])
    }
  })

  it('a move hands back the moved space and every space below it', async () => {
    const target = await createSpaceRow('Climate', null, me)
    const head = await createSpaceRow('Storage', null, me)
    const child = await createSpaceRow('Thermal', head, me)
    await createSpaceRow('Elsewhere', null, me)

    const moved = await Effect.runPromise(
      moveSpaceProgram(me, { id: head, parentId: target }),
    )
    expect(moved.reembed.map((s) => s.entityId).sort()).toEqual(
      [head, child].sort(),
    )
    expect(moved.reembed.every((s) => s.sourceKind === 'space')).toBe(true)
  })

  it('an archive deletes the subtree’s fingerprints in its own transaction; a restore hands them back', async () => {
    const head = await createSpaceRow('Geothermal', null, me)
    const child = await createSpaceRow('Drilling', head, me)
    const kept = await createSpaceRow('Nuclear', null, me)
    for (const id of [head, child, kept]) await runJob(id)

    await Effect.runPromise(archiveSpaceProgram(me, head))
    expect(await spaceChunks(head)).toEqual([])
    expect(await spaceChunks(child)).toEqual([])
    expect(await spaceChunks(kept)).toHaveLength(1)

    const restored = await Effect.runPromise(restoreSpaceProgram(me, head))
    expect(restored.reembed.map((s) => s.entityId).sort()).toEqual(
      [head, child].sort(),
    )
  })
})

describe('the catch-up for spaces no trigger reached', () => {
  const catchUp = () => Effect.runPromise(enqueueMissingFingerprintsProgram())
  const queuedSpaces = async () =>
    (await queued()).flatMap((d) =>
      d['sourceKind'] === 'space' ? [d['entityId']] : [],
    )

  it('queues nothing with no embedding model set', async () => {
    await createSpaceRow('Unfingerprinted', null, me)
    expect(await catchUp()).toBe(0)
    expect(await queued()).toEqual([])
  })

  it('queues each live space with no fingerprint, and never one that has one or is archived', async () => {
    // Fingerprinted before the pin, so the job writes its rows unvectored.
    const done = await createSpaceRow('Fingerprinted', null, me)
    await runJob(done)
    const bare = await createSpaceRow('Never touched', null, me)
    const archived = await createSpaceRow('Shelved', null, me)
    await Effect.runPromise(archiveSpaceProgram(me, archived))
    await Effect.runPromise(
      saveEmbeddingKeyProgram(me, {
        provider: 'openai',
        key: 'sk-embed-test-0000',
      }),
    )
    await Effect.runPromise(
      pinEmbeddingProgram({
        provider: 'openai',
        model: 'text-embedding-3-small',
      }),
    )
    const { enqueued } = await import('#/test/queue-stub')
    enqueued.length = 0

    const sent = await catchUp()
    const spaces = await queuedSpaces()
    expect(spaces).toContain(bare)
    expect(spaces).not.toContain(done)
    expect(spaces).not.toContain(archived)
    expect(sent).toBe(spaces.length)

    // Once its fingerprint exists, the space is no longer missing.
    await db.insert(chunk).values({
      entityId: bare,
      sourceKind: 'space',
      sourceKey: '',
      idx: 0,
      text: 'Never touched',
    })
    enqueued.length = 0
    await catchUp()
    expect(await queuedSpaces()).not.toContain(bare)
  })
})
