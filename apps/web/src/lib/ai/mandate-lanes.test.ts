import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { simulateReadableStream } from 'ai'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { eq, isNotNull } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  aiRun,
  aiUsage,
  chunk,
  document,
  entity,
  interaction,
  interactionEntity,
  link,
  note,
  space,
  workspace,
} from '@spaces/db/schema'
import { mandate } from '@spaces/db/schema/workspace'
import { createAttributeProgram } from '@spaces/core/writes/attributes/create'
import {
  createObjectProgram,
  createRecordProgram,
} from '@spaces/core/writes/attributes/object-registry'
import { updateAttributeProgram } from '@spaces/core/writes/attributes/update'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { prepEvents } from '#/lib/interactions/meeting-prep'
import { attributeRunProgram } from './attribute-run'
import { classifyDocumentProgram } from './classify-document'
import { embedDocumentProgram } from './embed-document'
import { pinEmbeddingProgram } from './embedding-pin'
import { saveEmbeddingKeyProgram } from './providers/embed/settings'
import { PIN_DIMS } from './providers/embed/ids'
import { readDeckSummarizeProgram } from './read-deck-summarize'
import { recordedNoteTasksProgram } from './recorded-note-tasks'
import { setAiRouteProgram } from './route'
import { suggestSpacesProgram } from './suggest-spaces'
import { summarizeProgram } from './summarize'
import { usageViewProgram } from './usage'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * The fund's mandate, lane by lane: what each request a model is handed
 * carries of it, through injected models (no network). A judging lane — an
 * AI column, Suggest spaces, Prep, a summary — carries it exactly once when
 * one is recorded and not at all otherwise; a mechanical lane — extract,
 * classify a document, embed — never does. Also the cache reads each call
 * reports, kept on `ai_usage` and rolled up on `ai_run`.
 */

const USER = FIXTURE_ACTOR.id
const MARK = 'Back founders building heat pumps for cold climates'

/** What a model was handed: the system part, then the messages. */
type Prompt = MockLanguageModelV4['doGenerateCalls'][number]['prompt']

const times = (hay: string, needle: string) => hay.split(needle).length - 1
const whole = (prompt: Prompt) => JSON.stringify(prompt)
const systemOf = (prompt: Prompt) => {
  const first = prompt.at(0)
  if (first?.role !== 'system') throw new Error('no system part')
  return first
}
const restOf = (prompt: Prompt) =>
  JSON.stringify(prompt.filter((m) => m.role !== 'system'))

/** The active mandate, its memo carrying `MARK`; once per file is enough. */
async function recordMandate() {
  if ((await db.select({ id: mandate.id }).from(mandate)).length > 0) return
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Mandate', createdBy: USER })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('insert returned nothing')
  await db.insert(note).values({
    entityId: ent.id,
    authorId: USER,
    kind: 'memo',
    bodyMd: MARK,
    visibility: 'shared',
  })
  await db
    .insert(mandate)
    .values({ noteEntityId: ent.id, stages: ['Seed'], geos: ['Nordics'] })
}

const clearMandate = () => db.delete(mandate).where(isNotNull(mandate.id))

const usage = (tokensIn: number, tokensOut: number, cacheRead?: number) => ({
  inputTokens: {
    total: tokensIn,
    noCache: tokensIn - (cacheRead ?? 0),
    cacheRead,
    cacheWrite: undefined,
  },
  outputTokens: { total: tokensOut, text: tokensOut, reasoning: undefined },
})

/** A model answering every call with `text`. */
function model(text: string, cacheRead?: number) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doGenerate: () =>
      Promise.resolve({
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: usage(900, 120, cacheRead),
        warnings: [],
      }),
  })
}

function streamingModel(text: string, cacheRead?: number) {
  return new MockLanguageModelV4({
    provider: 'mock',
    modelId: 'mock-model',
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: text },
            { type: 'text-end' as const, id: 't' },
            {
              type: 'finish' as const,
              finishReason: { unified: 'stop' as const, raw: 'stop' },
              usage: usage(30, 7, cacheRead),
            },
          ],
        }),
      }),
  })
}

const route = (lane: 'extract' | 'classify' | 'synthesize') =>
  Effect.runPromise(
    setAiRouteProgram({
      lane,
      sensitivity: 'normal',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
    }),
  )

async function aCompany(name: string) {
  const tag = randomUUID().slice(0, 8)
  const made = await resolveEntity({
    kind: 'company',
    name: `${name} ${tag}`,
    keys: { domain: `${name.toLowerCase()}-${tag}.example` },
    source: { class: 'manual' },
  })
  return made.entityId
}

async function noteOn(recordId: string, bodyMd: string) {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Call', createdBy: USER })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('insert returned nothing')
  await db.insert(note).values({
    entityId: ent.id,
    title: 'Call',
    bodyMd,
    authorId: USER,
    visibility: 'shared',
  })
  await db.insert(link).values({
    fromEntityId: ent.id,
    toEntityId: recordId,
    relation: 'tagged_in',
    source: 'manual',
  })
  return ent.id
}

/** A company, and a chunked, extracted deck filed against it. */
async function deckOnCompany() {
  const tag = randomUUID().slice(0, 8)
  const companyId = await aCompany('Deckco')
  const docEnt = (
    await db
      .insert(entity)
      .values({ kind: 'document', canonicalName: `deck-${tag}.pdf` })
      .returning({ id: entity.id })
  ).at(0)
  if (!docEnt) throw new Error('no document entity')
  // Exempt from the one-writer rule: a fixture wanting a deck already
  // extracted. A fresh blob sha, so the extract step is a real call.
  await db.insert(document).values({
    entityId: docEnt.id,
    filename: `deck-${tag}.pdf`,
    kind: 'deck',
    sourceClass: 'manual',
    extractionStatus: 'done',
    extractedText: 'Deckco builds liquid cooling for edge DCs. Berlin. Seed.',
    blobSha: `sha-${tag}`,
  })
  await db.insert(chunk).values(
    [
      'Deckco: liquid cooling for edge data centres.',
      'Raising a seed round. HQ Berlin.',
    ].map((text, idx) => ({
      entityId: docEnt.id,
      sourceKind: 'document' as const,
      idx,
      text,
    })),
  )
  await db.insert(link).values({
    fromEntityId: docEnt.id,
    toEntityId: companyId,
    relation: 'tagged_in',
    source: 'manual',
  })
  return { companyId, documentId: docEnt.id }
}

describe('an AI column — the mandate in each row’s context, never in the cached prefix', () => {
  it('carries it once per row with a mandate and not otherwise, the system part byte-identical across rows either way', async () => {
    await route('synthesize')
    const tag = randomUUID().slice(0, 8)
    const objectId = (
      await Effect.runPromise(
        createObjectProgram({
          singular: `Fund ${tag}`,
          plural: `Funds ${tag}`,
          createdBy: USER,
        }),
      )
    ).id
    const thesis = (
      await Effect.runPromise(
        createAttributeProgram({
          objectId,
          name: 'Thesis',
          type: 'text',
          createdBy: USER,
        }),
      )
    ).id
    await Effect.runPromise(
      updateAttributeProgram({
        id: thesis,
        config: { ai: { mode: 'prompt', prompt: 'What is the thesis?' } },
      }),
    )
    const row = async (name: string) => {
      const id = (
        await Effect.runPromise(
          createRecordProgram({
            objectId,
            name: `${name} ${tag}`,
            actor: { type: 'user', id: USER },
            source: 'manual',
          }),
        )
      ).id
      await noteOn(id, `${name} backs seed-stage climate founders.`)
      return id
    }
    const [north, south] = [await row('Northwind'), await row('Southwind')]
    // A reason and no field: the call is made, nothing is proposed, and the
    // cell can be pressed again.
    const m = model(JSON.stringify({ reason: 'The notes say so.' }))
    const press = (entityId: string) =>
      Effect.runPromise(
        attributeRunProgram({
          entityId,
          attributeId: thesis,
          userId: USER,
          model: m,
        }),
      )

    await clearMandate()
    await press(north)
    await recordMandate()
    await press(north)
    await press(south)

    const [without, withNorth, withSouth] = m.doGenerateCalls.map(
      (c) => c.prompt,
    )
    expect(times(whole(without), MARK)).toBe(0)
    expect(times(whole(withNorth), MARK)).toBe(1)
    expect(times(whole(withSouth), MARK)).toBe(1)
    // The mandate is a context item of the row, in the user part: the
    // prefix — the system part and its cache marker — is the lane's alone.
    expect(times(restOf(withNorth), MARK)).toBe(1)
    expect(JSON.stringify(systemOf(withNorth))).not.toContain(MARK)
    expect(systemOf(withNorth).providerOptions).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    })
    expect(systemOf(withSouth)).toEqual(systemOf(withNorth))
    expect(systemOf(without)).toEqual(systemOf(withNorth))
  })
})

describe('Suggest spaces — the mandate in the system part every level shares', () => {
  it('carries it once, in the system part, with a mandate and not otherwise', async () => {
    await route('classify')
    const tag = randomUUID().slice(0, 8)
    const top = (
      await db
        .insert(entity)
        .values({ kind: 'space', canonicalName: `Climate ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!top) throw new Error('insert returned nothing')
    await db.insert(space).values({
      entityId: top.id,
      parentId: null,
      slug: `climate_${tag}`,
      path: `climate_${tag}`,
    })
    const company = await aCompany('Heatco')
    await noteOn(company, 'Heatco sells heat pumps.')
    const m = model(JSON.stringify({ spaces: [], reason: 'Nothing fits.' }))
    const ask = () =>
      Effect.runPromise(
        suggestSpacesProgram({ entityId: company, userId: USER, model: m }),
      )

    await clearMandate()
    await ask()
    await recordMandate()
    await ask()

    const [without, withMandate] = m.doGenerateCalls.map((c) => c.prompt)
    expect(times(whole(without), MARK)).toBe(0)
    expect(times(whole(withMandate), MARK)).toBe(1)
    expect(JSON.stringify(systemOf(withMandate))).toContain(MARK)
    expect(restOf(withMandate)).not.toContain(MARK)
  })
})

describe('Prep — the mandate in the streamed brief’s context', () => {
  async function meeting(records: ReadonlyArray<string>) {
    const row = (
      await db
        .insert(interaction)
        .values({
          kind: 'meeting',
          subject: 'Intro',
          occurredAt: new Date('2026-10-14T09:30:00.000Z'),
          meta: {
            kind: 'meeting',
            ends_at: '2026-10-14T10:00:00.000Z',
            status: 'scheduled',
            conference_url: null,
            organizer: null,
            recurring_instance_id: null,
            rsvp: {},
          },
        })
        .returning({ id: interaction.id })
    ).at(0)
    if (!row) throw new Error('insert returned nothing')
    for (const entityId of records)
      await db
        .insert(interactionEntity)
        .values({ interactionId: row.id, entityId })
    return row.id
  }

  /** The brief streamed to its end; the prompt the model was handed. */
  async function brief(records: ReadonlyArray<string>, cacheRead?: number) {
    const m = streamingModel('A brief.', cacheRead)
    const events = []
    for await (const e of prepEvents({
      userId: USER,
      interactionId: await meeting(records),
      model: m,
    }))
      events.push(e)
    expect(events.at(-1)?.type).toBe('done')
    return m.doStreamCalls[0].prompt
  }

  it('carries it once with a mandate, not otherwise, and the stream’s cache reads reach ai_usage', async () => {
    await route('synthesize')
    const a = await aCompany('Prepco')
    const b = await aCompany('Otherco')
    await noteOn(a, 'Raising a seed.')
    await noteOn(b, 'Raising an A.')

    await clearMandate()
    expect(times(whole(await brief([a, b])), MARK)).toBe(0)
    await recordMandate()
    // Two linked records: the mandate both contexts read is sent once.
    expect(times(whole(await brief([a, b], 20)), MARK)).toBe(1)

    const rows = await db
      .select({
        tokensIn: aiUsage.tokensIn,
        tokensCached: aiUsage.tokensCached,
      })
      .from(aiUsage)
      .where(eq(aiUsage.lane, 'synthesize'))
    expect(rows).toContainEqual({ tokensIn: 30, tokensCached: 20 })
    expect(rows).toContainEqual({ tokensIn: 30, tokensCached: null })
  })
})

describe('Summarize — a record, and a deck read then summarized', () => {
  it('a record’s summary carries it once with a mandate and not otherwise', async () => {
    await route('synthesize')
    const company = await aCompany('Sumco')
    await noteOn(company, 'Sumco raised a seed in 2026.')
    const m = model('Sumco raised a seed.')
    const summarize = () =>
      Effect.runPromise(
        summarizeProgram({
          recordId: company,
          documentId: null,
          userId: USER,
          model: m,
        }),
      )
    await clearMandate()
    await summarize()
    await recordMandate()
    await summarize()
    const [without, withMandate] = m.doGenerateCalls.map((c) => c.prompt)
    expect(times(whole(without), MARK)).toBe(0)
    expect(times(whole(withMandate), MARK)).toBe(1)
  })

  it('Read deck and summarize: the summary carries it once, the extract call never; the cached count lands on ai_usage, the step and the run', async () => {
    await route('extract')
    await route('synthesize')
    const pass = async (cacheRead?: number) => {
      const { companyId, documentId } = await deckOnCompany()
      const extract = model('{}')
      const synthesize = model(
        `Deckco cools edge data centres [doc:${documentId}#0].`,
        cacheRead,
      )
      const result = await Effect.runPromise(
        readDeckSummarizeProgram({
          documentId,
          recordId: companyId,
          userId: USER,
          extractModel: extract,
          synthesizeModel: synthesize,
        }),
      )
      return {
        runId: result.runId,
        extract: whole(extract.doGenerateCalls[0].prompt),
        synthesize: whole(synthesize.doGenerateCalls[0].prompt),
      }
    }

    await clearMandate()
    const without = await pass()
    expect(times(without.extract, MARK)).toBe(0)
    expect(times(without.synthesize, MARK)).toBe(0)

    await recordMandate()
    const withMandate = await pass(600)
    expect(times(withMandate.extract, MARK)).toBe(0)
    expect(times(withMandate.synthesize, MARK)).toBe(1)

    // The extract call reported no cache reads, the summary 600 of its 900.
    const calls = await db
      .select({ lane: aiUsage.lane, tokensCached: aiUsage.tokensCached })
      .from(aiUsage)
      .where(eq(aiUsage.runId, withMandate.runId))
    expect(calls).toHaveLength(2)
    expect(calls).toContainEqual({ lane: 'extract', tokensCached: null })
    expect(calls).toContainEqual({ lane: 'synthesize', tokensCached: 600 })
    const run = (
      await db.select().from(aiRun).where(eq(aiRun.id, withMandate.runId))
    ).at(0)
    expect(run?.steps.map((s) => s.tokens_cached)).toEqual([null, 600])
    expect(run?.tokensCached).toBe(600)
    expect(
      (await db.select().from(aiRun).where(eq(aiRun.id, without.runId))).at(0)
        ?.tokensCached,
    ).toBeNull()

    const view = await Effect.runPromise(usageViewProgram(USER))
    expect(view.runs.find((r) => r.id === withMandate.runId)).toMatchObject({
      tokensIn: 1800,
      tokensCached: 600,
    })
    // Today's share counts only the calls that reported a cached count.
    expect(view.today.cached?.tokensCached).toBeGreaterThanOrEqual(600)
  })
})

describe('the mechanical lanes never carry it', () => {
  it('classify a document', async () => {
    await recordMandate()
    await route('classify')
    const company = await aCompany('Kindco')
    const doc = (
      await db
        .insert(entity)
        .values({ kind: 'document', canonicalName: 'notes.txt' })
        .returning({ id: entity.id })
    ).at(0)
    if (!doc) throw new Error('insert returned nothing')
    await db.insert(document).values({
      entityId: doc.id,
      filename: 'notes.txt',
      kind: 'other',
      sourceClass: 'manual',
      extractionStatus: 'done',
      extractedText: 'Board minutes of the third quarter.',
    })
    await db.insert(link).values({
      fromEntityId: doc.id,
      toEntityId: company,
      relation: 'tagged_in',
      source: 'manual',
    })
    const m = model(
      JSON.stringify({
        kinds: [{ kind: 'board_pack', confidence: 0.8 }],
        reason: 'Minutes.',
      }),
    )
    await Effect.runPromise(
      classifyDocumentProgram({ documentId: doc.id, model: m }),
    )
    expect(m.doGenerateCalls).toHaveLength(1)
    expect(whole(m.doGenerateCalls[0].prompt)).not.toContain(MARK)
  })

  it('extract a recorded note’s action items', async () => {
    await recordMandate()
    await route('extract')
    const company = await aCompany('Taskco')
    const meetingRow = (
      await db
        .insert(interaction)
        .values({
          kind: 'meeting',
          subject: 'Taskco call',
          occurredAt: new Date('2026-10-14T09:30:00.000Z'),
        })
        .returning({ id: interaction.id })
    ).at(0)
    if (!meetingRow) throw new Error('insert returned nothing')
    await db
      .insert(interactionEntity)
      .values({ interactionId: meetingRow.id, entityId: company })
    const noteId = await noteOn(company, 'Send the data room by Friday.')
    const m = model(JSON.stringify({ items: [] }))
    await Effect.runPromise(
      recordedNoteTasksProgram({
        interactionId: meetingRow.id,
        noteId,
        model: m,
      }),
    )
    expect(m.doGenerateCalls).toHaveLength(1)
    expect(whole(m.doGenerateCalls[0].prompt)).not.toContain(MARK)
  })

  it('embed a document’s chunks', async () => {
    await recordMandate()
    await db
      .insert(workspace)
      .values({ id: 1, name: 'Fund', settings: {} })
      .onConflictDoNothing()
    await Effect.runPromise(
      saveEmbeddingKeyProgram(USER, {
        provider: 'openai',
        key: 'sk-embed-test-mandate',
      }),
    )
    await Effect.runPromise(
      pinEmbeddingProgram({
        provider: 'openai',
        model: 'text-embedding-3-small',
      }),
    )
    const { documentId } = await deckOnCompany()
    const sent: Array<string> = []
    const m = new MockEmbeddingModelV4({
      provider: 'mock',
      modelId: 'mock-embedding',
      maxEmbeddingsPerCall: 2048,
      doEmbed: ({ values }) => {
        sent.push(...values)
        return Promise.resolve({
          embeddings: values.map(() =>
            Array.from({ length: PIN_DIMS }, () => 0.1),
          ),
          usage: { tokens: 5 },
          warnings: [],
        })
      },
    })
    await Effect.runPromise(embedDocumentProgram({ documentId, model: m }))
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.join('\n')).not.toContain(MARK)
    const rows = await db
      .select({ tokensCached: aiUsage.tokensCached })
      .from(aiUsage)
      .where(eq(aiUsage.lane, 'embed'))
    expect(rows.every((r) => r.tokensCached === null)).toBe(true)
  })
})
