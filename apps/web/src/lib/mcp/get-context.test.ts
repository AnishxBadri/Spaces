import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option } from 'effect'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  chunk,
  document,
  entity,
  entitySpace,
  link,
  note,
  objectDef,
  space,
  term,
  workspace,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import {
  setSpaceCriteriaLine,
  setTermDefinitionLine,
} from '@spaces/core/writes/standing/write'
import { recordContextProgram } from '@spaces/core/writes/context/record'
import type { RecordContextItem } from '@spaces/core/writes/context/record'
import { ref } from '@spaces/core/context/ref'
import { SIMILAR_SHARE } from '@spaces/core/context/rank'
import { PIN_DIMS } from '#/lib/ai/providers/embed/ids'
import { SimilarLaneLive } from '#/lib/ai/similar'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { toolRegistry } from './registry'
import { recordUrlsProgram } from './tools-read'

/**
 * `get_context` with `space`: the record is read from that space's path,
 * criteria and terms alike, whether or not it is filed there; the space is
 * named as `query_records` names one, and an unknown one is refused.
 */

const tag = randomUUID().slice(0, 6)
const caller = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'token' as const, tokenId: 'get-context-test' },
}

const call = (input: unknown) =>
  Effect.runPromiseExit(toolRegistry.call('get_context', caller, input))

async function anEntity(kind: 'company' | 'space' | 'term', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error(`no ${kind}`)
  return row.id
}

async function aSpace(name: string) {
  const id = await anEntity('space', name)
  const slug = `${name.toLowerCase()}_${tag}`
  await db.insert(space).values({ entityId: id, slug, path: slug })
  return id
}

async function aTerm(name: string, definition: string, spaceId: string) {
  const id = await anEntity('term', name)
  await db.insert(term).values({ entityId: id, name, spaceId })
  await db.transaction((tx) =>
    setTermDefinitionLine(tx, FIXTURE_ACTOR.id, id, definition),
  )
}

describe('get_context with a space', () => {
  it('reads the space’s criteria and terms for a company not filed there, and refuses an unknown space by name', async () => {
    const aero = await aSpace(`Aerospace${tag}`)
    const bio = await aSpace(`Biotech${tag}`)
    const word = `Stage${tag}`
    await aTerm(word, 'Flight-test milestone.', aero)
    await aTerm(word, 'Clinical phase.', bio)
    await db.transaction((tx) =>
      setSpaceCriteriaLine(tx, FIXTURE_ACTOR.id, bio, 'Molecules only.'),
    )
    const co = await anEntity('company', `Rocketco ${tag}`)
    await db.insert(entitySpace).values({ entityId: co, spaceId: aero })

    const exit = await call({ entity: co, task: word, space: `Biotech${tag}` })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    const out = JSON.stringify(exit.value.value)
    expect(out).toContain(`Criteria · Biotech${tag}: Molecules only.`)
    expect(out).toContain(`${word} (in Biotech${tag}): Clinical phase.`)
    expect(out).not.toContain('Flight-test milestone.')

    const refused = await call({ entity: co, space: 'Nowhere' })
    if (Exit.isSuccess(refused)) throw new Error('expected a refusal')
    const failure = Cause.findErrorOption(refused.cause)
    expect(Option.isSome(failure) && failure.value.message).toBe(
      'No space "Nowhere"',
    )
  })
})

describe('get_context and memory', () => {
  it('reads its caller’s own memory, cited as theirs, and never another member’s', async () => {
    const { standingLine } = await import('@spaces/db/schema')
    const other = (
      await db
        .insert(user)
        .values({
          id: `ctx-other-${tag}`,
          name: 'Other',
          email: `ctx-other-${tag}@example.test`,
          role: 'admin',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!other) throw new Error('no user')
    await db.insert(standingLine).values([
      { kind: 'guidance', userId: FIXTURE_ACTOR.id, text: `Mine ${tag}.` },
      { kind: 'guidance', userId: other.id, text: `Theirs ${tag}.` },
    ])
    const co = await anEntity('company', `Memco ${tag}`)

    const exit = await call({ entity: co })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    const out = JSON.stringify(exit.value.value)
    expect(out).toContain(`"text":"Memory · yours: Mine ${tag}."`)
    expect(out).toContain('"cite":"Memory · yours"')
    expect(out).not.toContain(`Theirs ${tag}.`)

    const theirs = await Effect.runPromiseExit(
      toolRegistry.call(
        'get_context',
        { ...caller, userId: other.id },
        { entity: co },
      ),
    )
    if (Exit.isFailure(theirs)) throw new Error(Cause.pretty(theirs.cause))
    const read = JSON.stringify(theirs.value.value)
    expect(read).toContain(`Memory · yours: Theirs ${tag}.`)
    expect(read).not.toContain(`Mine ${tag}.`)
  })
})

/**
 * Past decisions on other companies. Chunks carry chosen vectors, as the
 * lane's own test writes them: the seed's own chunks sit on axis 0, and the
 * other company's close reason a short cosine distance away. The pin is
 * written straight into `workspace.settings`; nothing here embeds.
 */
describe('get_context and past decisions on other companies', () => {
  const MODEL = 'text-embedding-3-small'
  const toward = (axis: number, lean?: { axis: number; by: number }) => {
    const v = Array.from({ length: PIN_DIMS }, () => 0)
    v[axis] = 1
    if (lean) v[lean.axis] = lean.by
    return v
  }
  async function setPin(pinned: boolean) {
    const settings = pinned
      ? {
          embedding: {
            provider: 'openai',
            model: MODEL,
            dims: PIN_DIMS,
            pinned_at: '2026-09-01T00:00:00.000Z',
          },
        }
      : {}
    await db
      .insert(workspace)
      .values({ id: 1, name: 'Fund', settings })
      .onConflictDoUpdate({ target: workspace.id, set: { settings } })
  }
  async function record(
    kind: 'company' | 'deal',
    name: string,
    values: Record<string, string> = {},
  ) {
    const obj = (
      await db
        .select({ id: objectDef.id })
        .from(objectDef)
        .where(eq(objectDef.slug, kind === 'company' ? 'companies' : 'deals'))
    ).at(0)
    if (!obj) throw new Error(`no ${kind} object`)
    const row = (
      await db
        .insert(entity)
        .values({ kind, canonicalName: name, objectId: obj.id, values })
        .returning({ id: entity.id })
    ).at(0)
    if (!row) throw new Error(`no ${kind}`)
    return row.id
  }
  async function dealOf(companyId: string, name: string, stage: string) {
    const id = await record('deal', name, { stage })
    await db.insert(link).values({
      fromEntityId: id,
      toEntityId: companyId,
      relation: 'references',
      attrSlug: 'company',
      source: 'manual',
    })
    return id
  }
  async function aChunk(
    entityId: string,
    sourceKind: 'attribute' | 'note' | 'document',
    text: string,
    embedding: Array<number>,
  ) {
    await db.insert(chunk).values({
      entityId,
      sourceKind,
      ...(sourceKind === 'attribute' ? { sourceKey: 'close_reason' } : {}),
      idx: 0,
      text,
      embedding,
      embeddingModel: MODEL,
    })
  }

  const ids: Record<string, string> = {}
  const reason = 'Passed: founders could not sell to hyperscalers.'
  const secret = `I did not trust the CEO ${tag}.`

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01') })
    await setPin(true)
    // The seed: a company, its live deal, and their own history.
    ids.co = await record('company', `Coldplate ${tag}`)
    ids.deal = await dealOf(ids.co, `Coldplate seed ${tag}`, 'screening')
    await aChunk(
      ids.deal,
      'attribute',
      'Cold plates for edge racks.',
      toward(0),
    )
    // The company's own earlier pass is its history, never another's.
    ids.ownPass = await dealOf(ids.co, `Coldplate pre-seed ${tag}`, 'passed')
    await aChunk(ids.ownPass, 'attribute', 'Passed: too early.', toward(0))

    // Another company, passed on for a reason that reads alike.
    ids.other = await record('company', `Frostbyte ${tag}`)
    ids.otherDeal = await dealOf(ids.other, `Frostbyte seed ${tag}`, 'passed')
    await aChunk(
      ids.otherDeal,
      'attribute',
      reason,
      toward(0, { axis: 1, by: 0.2 }),
    )
    // A teammate's private pass note on it: the nearest chunk of all.
    const teammate = (
      await db
        .insert(user)
        .values({
          id: `ctx-mate-${randomUUID().slice(0, 8)}`,
          name: 'Other Partner',
          email: `${randomUUID()}@fund.example`,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!teammate) throw new Error('no user')
    const noteRow = (
      await db
        .insert(entity)
        .values({ kind: 'note', canonicalName: 'Private doubts' })
        .returning({ id: entity.id })
    ).at(0)
    if (!noteRow) throw new Error('no note')
    ids.privateNote = noteRow.id
    await db.insert(note).values({
      entityId: noteRow.id,
      title: 'Private doubts',
      bodyMd: secret,
      authorId: teammate.id,
      visibility: 'private',
    })
    await db.insert(link).values({
      fromEntityId: noteRow.id,
      toEntityId: ids.otherDeal,
      relation: 'tagged_in',
      source: 'manual',
    })
    await aChunk(noteRow.id, 'note', secret, toward(0))
  })

  afterEach(async () => {
    vi.useRealTimers()
    await setPin(false)
  })

  const items = async (entityId: string, budget?: number) => {
    const exit = await call({
      entity: entityId,
      ...(budget === undefined ? {} : { budget }),
    })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    return exit
  }
  const laneOf = (value: unknown): Array<RecordContextItem> =>
    JSON.parse(JSON.stringify(value)).items.filter(
      (i: RecordContextItem) => i.similar,
    )
  /** The answer with the lane off, as `get_context` gave it before. */
  const withoutLane = (entityId: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const out = yield* recordContextProgram({
          entityId,
          user: { id: FIXTURE_ACTOR.id },
          audience: 'asker',
          asOf: new Date().toISOString(),
          budgetChars: 8000,
          similar: false,
        }).pipe(Effect.provide(SimilarLaneLive))
        const urls = yield* recordUrlsProgram([out.seed.id])
        return {
          ...out,
          seed: { ...out.seed, url: urls.get(out.seed.id) ?? null },
        }
      }),
    )

  it('returns another company’s close reason for a deal and for a company, marked as that company’s', async () => {
    for (const seed of [ids.deal, ids.co]) {
      const lane = laneOf((await items(seed)).value.value)
      expect(lane.map((i) => i.ref)).toEqual([
        ref.attr(ids.otherDeal, 'close_reason'),
      ])
      expect(lane[0]).toMatchObject({
        similar: true,
        otherCompany: { id: ids.other, name: `Frostbyte ${tag}` },
        text: `Another company’s decision, not this one’s — Frostbyte ${tag}: close reason on Frostbyte seed ${tag} (Passed): ${reason}`,
      })
    }
  })

  it('never returns a judgment the asker may not read', async () => {
    const out = JSON.stringify((await items(ids.deal)).value.value)
    expect(out).not.toContain(secret)
    expect(out).not.toContain(ref.note(ids.privateNote))
  })

  it('keeps the lane inside its share of the budget', async () => {
    for (const budget of [500, 1000, 2000]) {
      const used = laneOf((await items(ids.deal, budget)).value.value).reduce(
        (n, i) => n + i.text.length,
        0,
      )
      expect(used).toBeLessThanOrEqual(Math.floor(budget * SIMILAR_SHARE))
    }
    // A budget too small for the item drops it rather than overrunning.
    expect(laneOf((await items(ids.deal, 500)).value.value)).toEqual([])
  })

  it('returns none for a person, a space or a document', async () => {
    const person = (
      await db
        .insert(entity)
        .values({ kind: 'person', canonicalName: `Pat ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!person) throw new Error('no person')
    await aChunk(person.id, 'attribute', 'Cold plates.', toward(0))
    const spaceId = await aSpace(`Cooling${tag}`)
    const doc = (
      await db
        .insert(entity)
        .values({ kind: 'document', canonicalName: `deck-${tag}.pdf` })
        .returning({ id: entity.id })
    ).at(0)
    if (!doc) throw new Error('no document')
    // Exempt from the one-writer rule: a fixture with text already read.
    await db.insert(document).values({
      entityId: doc.id,
      filename: `deck-${tag}.pdf`,
      kind: 'deck',
      sourceClass: 'manual',
      extractionStatus: 'done',
    })
    await aChunk(doc.id, 'document', 'Cold plates deck.', toward(0))

    for (const seed of [person.id, spaceId, doc.id]) {
      const { value } = (await items(seed)).value
      expect(laneOf(value)).toEqual([])
      expect(value).toEqual(await withoutLane(seed))
    }
  })

  it('returns exactly the context without the lane when no embedding model is set', async () => {
    await setPin(false)
    for (const seed of [ids.deal, ids.co]) {
      const { value } = (await items(seed)).value
      expect(value).toEqual(await withoutLane(seed))
      expect(laneOf(value)).toEqual([])
    }
  })
})
