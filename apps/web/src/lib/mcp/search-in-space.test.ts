import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option } from 'effect'
import { MockEmbeddingModelV4 } from 'ai/test'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  chunk,
  company,
  document,
  entity,
  entitySpace,
  link,
  note,
  space,
  task,
  taskEntity,
  workspace,
} from '@spaces/db/schema'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { pinEmbeddingProgram } from '#/lib/ai/embedding-pin'
import { saveEmbeddingKeyProgram } from '#/lib/ai/providers/embed/settings'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import { searchAllProgram } from '#/lib/search/query'
import { clearQueryEmbeddingCache } from '#/lib/search/query-embedding'
import { toolRegistry } from './registry'

/**
 * `search_records` narrowed to a space: in every lane a match that belongs
 * in the space comes back and the same match outside it does not, a note
 * through the company it is filed on, and the space resolved as
 * `query_records` resolves it. Each lane's word is its own, so one lane
 * answers each question.
 */

const tag = randomUUID().slice(0, 6)
const ask = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'ask' as const, runId: null },
}

const call = async (input: unknown) => {
  const exit = await Effect.runPromiseExit(
    toolRegistry.call('search_records', ask, input),
  )
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  const hits = exit.value.value
  if (!Array.isArray(hits)) throw new Error('no hits')
  return {
    ids: hits.flatMap((h: unknown) =>
      typeof h === 'object' && h !== null && 'id' in h ? [String(h.id)] : [],
    ),
    input: exit.value.input,
  }
}

const refusal = async (input: unknown) => {
  const exit = await Effect.runPromiseExit(
    toolRegistry.call('search_records', ask, input),
  )
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
  const failure = Cause.findErrorOption(exit.cause)
  return Option.isSome(failure) ? failure.value.message : ''
}

let slugs = 0
async function aSpace(name: string, parent?: { id: string; path: string }) {
  slugs += 1
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no space')
  const slug = `si${tag}${String(slugs)}`
  const path = parent === undefined ? slug : `${parent.path}.${slug}`
  await db
    .insert(space)
    .values({ entityId: row.id, parentId: parent?.id ?? null, slug, path })
  return { id: row.id, path }
}

async function anEntity(kind: 'company' | 'note' | 'document', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error(`no ${kind}`)
  if (kind === 'company') await db.insert(company).values({ entityId: row.id })
  return row.id
}

const fileIn = (entityId: string, spaceId: string) =>
  db.insert(entitySpace).values({ entityId, spaceId })

const fileOn = (fromEntityId: string, toEntityId: string) =>
  db.insert(link).values({ fromEntityId, toEntityId, relation: 'tagged_in' })

async function aNote(title: string, body: string) {
  const id = await anEntity('note', title)
  await db.insert(note).values({
    entityId: id,
    title,
    bodyMd: body,
    authorId: FIXTURE_ACTOR.id,
    visibility: 'shared',
  })
  return id
}

async function aDeck(filename: string, text: string) {
  const id = await anEntity('document', filename)
  await db.insert(document).values({
    entityId: id,
    filename,
    kind: 'deck',
    sourceClass: 'manual',
    extractionStatus: 'done',
    extractedText: text,
    tsv: sql`to_tsvector('english', ${text})`,
  })
  return id
}

async function aTask(content: string, about: string) {
  const row = (
    await db
      .insert(task)
      .values({
        content,
        assigneeId: FIXTURE_ACTOR.id,
        createdBy: FIXTURE_ACTOR.id,
      })
      .returning({ id: task.id })
  ).at(0)
  if (!row) throw new Error('no task')
  await db.insert(taskEntity).values({ taskId: row.id, entityId: about })
  return row.id
}

type FiledSpace = { id: string; path: string }

const fx: {
  storage: FiledSpace
  cells: FiledSpace
  elsewhere: FiledSpace
  twins: Array<FiledSpace>
  inside: string
  outside: string
  inCells: string
} = {
  storage: { id: '', path: '' },
  cells: { id: '', path: '' },
  elsewhere: { id: '', path: '' },
  twins: [],
  inside: '',
  outside: '',
  inCells: '',
}

beforeAll(async () => {
  fx.storage = await aSpace(`Storage ${tag}`)
  fx.cells = await aSpace(`Cells ${tag}`, fx.storage)
  fx.elsewhere = await aSpace(`Elsewhere ${tag}`)
  fx.twins = [await aSpace(`Twin ${tag}`), await aSpace(`Twin ${tag}`)]

  fx.inside = await anEntity('company', `Quillfeather Inside ${tag}`)
  fx.outside = await anEntity('company', `Quillfeather Outside ${tag}`)
  fx.inCells = await anEntity('company', `Kestrelwick ${tag}`)
  await fileIn(fx.inside, fx.storage.id)
  await fileIn(fx.outside, fx.elsewhere.id)
  await fileIn(fx.inCells, fx.cells.id)
})

const storage = (includeDescendants?: boolean) => ({
  id: fx.storage.id,
  ...(includeDescendants === undefined ? {} : { includeDescendants }),
})

describe('search_records inside a space, lane by lane', () => {
  it('names: the record filed in the space, not the one outside', async () => {
    expect((await call({ query: 'quillfeather' })).ids).toEqual(
      expect.arrayContaining([fx.inside, fx.outside]),
    )
    const { ids, input } = await call({
      query: 'quillfeather',
      space: { id: `Storage ${tag}` },
    })
    expect(ids).toContain(fx.inside)
    expect(ids).not.toContain(fx.outside)
    expect(input).toBe(`“quillfeather” in Storage ${tag}`)
  })

  it('notes: one filed on a company in the space, or in the space itself', async () => {
    const onCompany = await aNote('Call', 'The zephyrine pack held charge.')
    const inSpace = await aNote('Memo', 'A zephyrine market memo.')
    const away = await aNote('Other', 'Zephyrine elsewhere.')
    await fileOn(onCompany, fx.inside)
    await fileIn(inSpace, fx.storage.id)
    await fileOn(away, fx.outside)

    expect((await call({ query: 'zephyrine' })).ids).toEqual(
      expect.arrayContaining([onCompany, inSpace, away]),
    )
    const { ids } = await call({ query: 'zephyrine', space: storage() })
    expect(ids).toEqual(expect.arrayContaining([onCompany, inSpace]))
    expect(ids).not.toContain(away)
  })

  it('document text: a file on a company in the space, not one outside', async () => {
    const inside = await aDeck('a.pdf', 'Brontide anode yields.')
    const away = await aDeck('b.pdf', 'Brontide anode yields too.')
    await fileOn(inside, fx.inside)
    await fileIn(away, fx.elsewhere.id)

    expect((await call({ query: 'brontide' })).ids).toEqual(
      expect.arrayContaining([inside, away]),
    )
    const { ids } = await call({ query: 'brontide', space: storage() })
    expect(ids).toContain(inside)
    expect(ids).not.toContain(away)
  })

  it('tasks: one about a record in the space, not one about a record outside', async () => {
    const inside = await aTask('Chase the gallimaufry numbers', fx.inside)
    const away = await aTask('Chase the gallimaufry numbers', fx.outside)

    expect((await call({ query: 'gallimaufry' })).ids).toEqual(
      expect.arrayContaining([inside, away]),
    )
    const { ids } = await call({ query: 'gallimaufry', space: storage() })
    expect(ids).toContain(inside)
    expect(ids).not.toContain(away)
  })

  it('leaves out a record filed only in a subspace when includeDescendants is false', async () => {
    expect(
      (await call({ query: 'kestrelwick', space: storage() })).ids,
    ).toContain(fx.inCells)
    expect(
      (await call({ query: 'kestrelwick', space: storage(false) })).ids,
    ).not.toContain(fx.inCells)
  })

  it('refuses an unknown space by name, and a shared name with the candidates', async () => {
    expect(
      await refusal({ query: 'quillfeather', space: { id: `Nowhere ${tag}` } }),
    ).toBe(`No space "Nowhere ${tag}"`)
    const shared = await refusal({
      query: 'quillfeather',
      space: { id: `Twin ${tag}` },
    })
    for (const twin of fx.twins) expect(shared).toContain(twin.id)
  })
})

describe('search inside a space, the vector lane', () => {
  const QUERY = 'heat rejection in racks'
  const MODEL = 'text-embedding-3-small'
  const near = () => {
    const v = Array.from({ length: PIN_DIMS }, () => 0)
    v[0] = 1
    return v
  }
  const far = () => {
    const v = Array.from({ length: PIN_DIMS }, () => 0)
    v[700] = 1
    return v
  }
  const model = new MockEmbeddingModelV4({
    provider: 'mock',
    modelId: 'mock-embedding',
    maxEmbeddingsPerCall: 2048,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((v) => (v === QUERY ? near() : far())),
      usage: { tokens: 4 },
      warnings: [],
    }),
  })

  beforeAll(async () => {
    clearQueryEmbeddingCache()
    await db
      .insert(workspace)
      .values({ id: 1, name: 'Fund', settings: {} })
      .onConflictDoNothing()
    await Effect.runPromise(
      saveEmbeddingKeyProgram(FIXTURE_ACTOR.id, {
        provider: 'openai',
        key: 'sk-embed-test-0000',
      }),
    )
    await Effect.runPromise(
      pinEmbeddingProgram({ provider: 'openai', model: MODEL }),
    )
  })

  // The pin would send the other describe's tool calls to a provider.
  afterAll(async () => {
    await db.update(workspace).set({ settings: {} }).where(eq(workspace.id, 1))
    clearQueryEmbeddingCache()
  })

  const search = (scope?: { includeDescendants: boolean }) =>
    Effect.runPromise(
      searchAllProgram(
        {
          userId: FIXTURE_ACTOR.id,
          q: QUERY,
          semantic: true,
          ...(scope === undefined
            ? {}
            : { space: { ...fx.storage, ...scope } }),
        },
        { model },
      ),
    ).then((hits) => hits.map((h) => h.id))

  it('a chunk filed on a company in the space, not one outside', async () => {
    const inside = await aNote('Loop', 'Cold plates on each accelerator.')
    const away = await aNote('Loop two', 'Cold plates on every accelerator.')
    await fileOn(inside, fx.inside)
    await fileOn(away, fx.outside)
    for (const id of [inside, away])
      await db.insert(chunk).values({
        entityId: id,
        sourceKind: 'note',
        sourceKey: '',
        idx: 0,
        text: 'Cold plates on each accelerator.',
        embedding: near(),
        embeddingModel: MODEL,
      })

    expect(await search()).toEqual(expect.arrayContaining([inside, away]))
    const scoped = await search({ includeDescendants: true })
    expect(scoped).toContain(inside)
    expect(scoped).not.toContain(away)
  })
})
