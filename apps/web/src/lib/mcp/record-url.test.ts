import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, space } from '@spaces/db/schema'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { recordPathOf, recordUrl } from './record-url'
import { toolRegistry } from './registry'

/**
 * Every record a tool returns carries `url`, its page on the app's own
 * origin, and every input that names a record takes its id or its exact
 * name, through the resolver `get_context` uses.
 */

const ORIGIN = 'https://deals.example.com'
const ID = '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11'

describe('recordPathOf', () => {
  it('maps each kind to its page', () => {
    expect(recordPathOf({ kind: 'company', id: ID })).toBe(`/companies/${ID}`)
    expect(recordPathOf({ kind: 'person', id: ID })).toBe(`/people/${ID}`)
    expect(recordPathOf({ kind: 'deal', id: ID })).toBe(`/deals/${ID}`)
    expect(recordPathOf({ kind: 'custom', id: ID, objectSlug: 'funds' })).toBe(
      `/o/funds/${ID}`,
    )
    expect(recordPathOf({ kind: 'space', id: ID })).toBe(`/spaces/${ID}`)
    expect(recordPathOf({ kind: 'note', id: ID })).toBe(`/notes/${ID}`)
    expect(recordPathOf({ kind: 'document', id: ID })).toBe(`/files/${ID}`)
    expect(recordPathOf({ kind: 'term', id: ID })).toBe(`/terms/${ID}`)
    expect(recordPathOf({ kind: 'holding', id: ID })).toBe(`/portfolio/${ID}`)
    // As Cmd-K sends a task: Tasks, with the row in focus.
    expect(recordPathOf({ kind: 'task', id: ID })).toBe(`/tasks?task=${ID}`)
  })

  it('has no page for a custom record whose object is unknown', () => {
    expect(recordPathOf({ kind: 'custom', id: ID, objectSlug: null })).toBe(
      null,
    )
    expect(recordUrl({ kind: 'custom', id: ID }, ORIGIN)).toBe(null)
  })
})

describe('recordUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is built on the configured APP_URL, its trailing slash dropped', () => {
    vi.stubEnv('APP_URL', `${ORIGIN}/`)
    expect(recordUrl({ kind: 'company', id: ID })).toBe(
      `${ORIGIN}/companies/${ID}`,
    )
  })

  it('keeps a path the app is served under', () => {
    vi.stubEnv('APP_URL', `${ORIGIN}/spaces-app`)
    expect(recordUrl({ kind: 'deal', id: ID })).toBe(
      `${ORIGIN}/spaces-app/deals/${ID}`,
    )
  })

  it('falls back to the default origin when APP_URL is unset', () => {
    vi.stubEnv('APP_URL', '')
    expect(recordUrl({ kind: 'space', id: ID })).toBe(
      `http://localhost:3000/spaces/${ID}`,
    )
  })
})

// ---------------------------------------------------------------------------
// The tools

const caller = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'token' as const, tokenId: 'record-url-test' },
}

const call = (name: string, input: unknown) =>
  Effect.runPromise(
    toolRegistry.call(name, caller, input).pipe(Effect.map((a) => a.value)),
  )

async function refusal(name: string, input: unknown): Promise<string> {
  const exit = await Effect.runPromiseExit(
    toolRegistry.call(name, caller, input),
  )
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
  const failure = Cause.findErrorOption(exit.cause)
  if (Option.isNone(failure)) throw new Error(Cause.pretty(exit.cause))
  return failure.value.message
}

async function aRecord(kind: 'company' | 'person', name: string) {
  return (
    await resolveEntity({ kind, name, keys: {}, source: { class: 'manual' } })
  ).entityId
}

/** Narrows a tool's answer to the fields a test reads. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value))
    throw new Error(`no ${key}`)
  return Object.entries(value).find(([k]) => k === key)?.[1]
}

describe('a record named, and linked', () => {
  const tag = randomUUID().slice(0, 6)

  beforeEach(() => {
    vi.stubEnv('APP_URL', ORIGIN)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('get_record takes a company’s exact name in any case and links to it', async () => {
    const name = `Acme Robotics ${tag}`
    const id = await aRecord('company', name)
    const record = await call('get_record', { id: name.toUpperCase() })
    expect(field(record, 'id')).toBe(id)
    expect(field(record, 'url')).toBe(`${ORIGIN}/companies/${id}`)
    // By id, as before.
    expect(field(await call('get_record', { id }), 'id')).toBe(id)
  })

  it('refuses an unknown name by name', async () => {
    expect(await refusal('get_record', { id: `Nobody ${tag}` })).toBe(
      `No record named "Nobody ${tag}"`,
    )
  })

  it('refuses a shared name with every candidate’s kind, object and id', async () => {
    const name = `Twin ${tag}`
    const co = await aRecord('company', name)
    const person = await aRecord('person', name)
    const message = await refusal('get_record', { id: name })
    expect(message).toContain(`2 records are named "${name}"`)
    expect(message).toContain(`${name} (company, companies, ${co})`)
    expect(message).toContain(`${name} (person, people, ${person})`)
  })

  it('answers a merged-away record’s name with its survivor', async () => {
    const survivor = await aRecord('company', `Survivor ${tag}`)
    await db.insert(entity).values({
      kind: 'company',
      canonicalName: `Merged Away ${tag}`,
      mergedIntoId: survivor,
    })
    const record = await call('get_record', { id: `merged away ${tag}` })
    expect(field(record, 'id')).toBe(survivor)
  })

  it('links search hits, query rows, the context seed, a proposal and space lines', async () => {
    const name = `Linkable ${tag}`
    const id = await aRecord('company', name)
    const url = `${ORIGIN}/companies/${id}`

    const hits = await call('search_records', { query: name })
    if (!Array.isArray(hits)) throw new Error('hits are a list')
    const hit: unknown = hits.find((h) => field(h, 'id') === id)
    expect(field(hit, 'url')).toBe(url)

    const rows = field(
      await call('query_records', { object: 'companies', limit: 200 }),
      'rows',
    )
    if (!Array.isArray(rows)) throw new Error('rows are a list')
    const row: unknown = rows.find((r) => field(r, 'id') === id)
    expect(field(row, 'url')).toBe(url)

    const context = await call('get_context', { entity: name })
    expect(field(field(context, 'seed'), 'url')).toBe(url)

    const proposal = await call('propose_suggestion', {
      entity: name,
      patch: { location: { value: 'Oslo', refs: [], confidence: 0.7 } },
      rationale: 'Read it',
    })
    expect(field(proposal, 'url')).toBe(url)

    const top = (
      await db
        .insert(entity)
        .values({ kind: 'space', canonicalName: `Mapped ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!top) throw new Error('no space')
    const slug = `mapped_${tag}`
    await db.insert(space).values({ entityId: top.id, slug, path: slug })
    const map = await call('list_spaces', { under: top.id })
    expect(field(map, 'links')).toEqual([
      { id: top.id, name: `Mapped ${tag}`, url: `${ORIGIN}/spaces/${top.id}` },
    ])
    // Beside the outline, never inside it.
    expect(String(field(map, 'outline'))).not.toContain(ORIGIN)
  })
})
