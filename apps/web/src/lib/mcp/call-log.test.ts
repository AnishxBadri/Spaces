import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { mcpCall, suggestion, workspace } from '@spaces/db/schema'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { createApiTokenProgram } from '#/lib/tokens/store'
import type { CreatedApiToken } from '#/lib/tokens/store'
import { buildMcpServer } from './server'
import { recordMcpCallProgram } from './call-log'

/**
 * The MCP call log and the per-token limits, through a real MCP client on
 * the server `handleMcpRequest` builds, with tokens minted by the real store.
 */

const COMPANY = 'Kestrel Turbines'
const fixture = { companyId: '' }

beforeAll(async () => {
  const co = await resolveEntity({
    kind: 'company',
    name: COMPANY,
    keys: { domain: 'kestrel-turbines.example' },
    source: { class: 'manual' },
  })
  fixture.companyId = co.entityId
})

afterEach(() => {
  vi.restoreAllMocks()
})

const mint = (name: string) =>
  Effect.runPromise(createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name }))

async function connect(token: CreatedApiToken) {
  const server = buildMcpServer({
    id: FIXTURE_ACTOR.id,
    name: 'Call log',
    email: 'call-log@spaces.test',
    tokenId: token.id,
    scopes: [],
    readOnly: token.readOnly,
  })
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'call-log', version: '0.0.0' })
  await client.connect(clientSide)
  return client
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const block = Array.isArray(result.content) ? result.content.at(0) : null
  if (!block || block.type !== 'text' || typeof block.text !== 'string')
    throw new Error('expected one text block')
  return block.text
}

const rowsOf = (tokenId: string) =>
  db.select().from(mcpCall).where(eq(mcpCall.tokenId, tokenId))

/** `n` earlier rows for a token, all at one instant. */
const earlier = (
  token: CreatedApiToken,
  n: number,
  at: Date,
  extra: Partial<typeof mcpCall.$inferInsert> = {},
) =>
  db.insert(mcpCall).values(
    Array.from({ length: n }, () => ({
      tokenId: token.id,
      userId: FIXTURE_ACTOR.id,
      tool: 'get_record',
      outcome: 'answered' as const,
      at,
      durationMs: 1,
      ...extra,
    })),
  )

describe('the MCP call log', () => {
  it('writes one row per call with the tool, the touched ids and answered, and no words', async () => {
    const token = await mint('logged')
    const client = await connect(token)
    const query = 'Kestrel'
    const result = await client.callTool({
      name: 'search_records',
      arguments: { query },
    })
    await client.close()
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain(COMPANY)

    const rows = await rowsOf(token.id)
    expect(rows).toHaveLength(1)
    expect(rows.at(0)).toMatchObject({
      userId: FIXTURE_ACTOR.id,
      tool: 'search_records',
      outcome: 'answered',
      wroteKind: null,
      wroteId: null,
    })
    expect(rows.at(0)?.touches).toContain(fixture.companyId)
    expect(rows.at(0)?.durationMs).toBeGreaterThanOrEqual(0)
    // Neither the question nor the answer is kept anywhere in the row.
    const stored = JSON.stringify(rows)
    expect(stored).not.toContain(query)
    expect(stored).not.toContain(COMPANY)
    // …nor is there a column that could hold them.
    expect(
      getTableConfig(mcpCall)
        .columns.map((c) => c.name)
        .sort(),
    ).toEqual([
      'at',
      'duration_ms',
      'id',
      'outcome',
      'token_id',
      'tool',
      'touches',
      'user_id',
      'wrote_id',
      'wrote_kind',
    ])
  })

  it('writes refused for a refused call, a bad input and an unknown tool alike', async () => {
    const token = await mint('refused')
    const client = await connect(token)
    const missing = await client.callTool({
      name: 'get_context',
      arguments: { entity: 'No Such Company' },
    })
    expect(missing.isError).toBe(true)
    const bad = await client.callTool({ name: 'get_record', arguments: {} })
    expect(bad.isError).toBe(true)
    const unknown = await client.callTool({ name: 'nope', arguments: {} })
    expect(unknown.isError).toBe(true)
    await client.close()

    const rows = await rowsOf(token.id)
    expect(rows.map((r) => [r.tool, r.outcome]).sort()).toEqual([
      ['get_context', 'refused'],
      ['get_record', 'refused'],
      ['nope', 'refused'],
    ])
    expect(JSON.stringify(rows)).not.toContain('No Such Company')
  })

  it('logs a proposal as what it wrote, with the suggestion’s id', async () => {
    const token = await mint('proposer')
    const client = await connect(token)
    const result = await client.callTool({
      name: 'propose_suggestion',
      arguments: {
        entity: fixture.companyId,
        patch: { location: { value: 'Bergen', refs: [], confidence: 0.6 } },
        rationale: 'Their site says Bergen',
      },
    })
    await client.close()
    expect(result.isError).toBeFalsy()
    const proposed = (
      await db
        .select({ id: suggestion.id })
        .from(suggestion)
        .where(eq(suggestion.entityId, fixture.companyId))
    ).at(0)
    const rows = await rowsOf(token.id)
    expect(rows).toHaveLength(1)
    expect(rows.at(0)).toMatchObject({
      tool: 'propose_suggestion',
      outcome: 'answered',
      wroteKind: 'proposal',
      wroteId: proposed?.id,
      touches: [fixture.companyId],
    })
    expect(JSON.stringify(rows)).not.toContain('Bergen')
  })

  it('a log that cannot be written never fails the call; the server says so', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    // No such token: the row's foreign key refuses it.
    await Effect.runPromise(
      recordMcpCallProgram({
        tokenId: '00000000-0000-4000-8000-000000000000',
        userId: FIXTURE_ACTOR.id,
        tool: 'get_record',
        touches: [],
        outcome: 'answered',
        wrote: null,
        at: new Date(),
        durationMs: 1,
      }),
    )
    expect(said).toHaveBeenCalledWith(
      '[mcp] call log write failed',
      expect.anything(),
    )
  })
})

describe('the call limit', () => {
  it('refuses the 121st call inside a minute, with the seconds until one is free, and logs it limited', async () => {
    const token = await mint('busy')
    // 120 calls 40 seconds ago: the window frees in 20 seconds.
    await earlier(token, 120, new Date(Date.now() - 40_000))
    const client = await connect(token)
    const result = await client.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    await client.close()
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Slow down: this token may make 120 calls a minute. Try again in 20 seconds.',
    )
    const rows = await rowsOf(token.id)
    expect(rows.filter((r) => r.outcome === 'limited')).toHaveLength(1)
  })

  it('counts neither limited calls nor calls older than a minute', async () => {
    const token = await mint('patient')
    await earlier(token, 119, new Date(Date.now() - 30_000))
    await earlier(token, 5, new Date(Date.now() - 10_000), {
      outcome: 'limited',
    })
    await earlier(token, 50, new Date(Date.now() - 61_000))
    const client = await connect(token)
    const result = await client.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    await client.close()
    expect(result.isError).toBeFalsy()
  })

  it('reads its number from the workspace row', async () => {
    await db
      .insert(workspace)
      .values({ id: 1, name: 'Fund', mcpCallsPerMinute: 3 })
      .onConflictDoUpdate({
        target: workspace.id,
        set: { mcpCallsPerMinute: 3 },
      })
    try {
      const token = await mint('tight')
      await earlier(token, 3, new Date(Date.now() - 55_000))
      const client = await connect(token)
      const result = await client.callTool({
        name: 'list_registry',
        arguments: {},
      })
      await client.close()
      expect(textOf(result)).toBe(
        'Slow down: this token may make 3 calls a minute. Try again in 5 seconds.',
      )
    } finally {
      await db
        .update(workspace)
        .set({ mcpCallsPerMinute: 120 })
        .where(eq(workspace.id, 1))
    }
  })
})

describe('the write limit', () => {
  it('refuses the 51st write inside 24 hours, and answers a read after it', async () => {
    const token = await mint('writer')
    await earlier(token, 50, new Date(Date.now() - 23 * 60 * 60 * 1000), {
      tool: 'propose_suggestion',
      wroteKind: 'proposal',
      wroteId: '00000000-0000-4000-8000-000000000001',
    })
    const client = await connect(token)
    const write = await client.callTool({
      name: 'propose_suggestion',
      arguments: {
        entity: fixture.companyId,
        patch: { location: { value: 'Oslo', refs: [], confidence: 0.6 } },
        rationale: 'One too many',
      },
    })
    expect(write.isError).toBe(true)
    expect(textOf(write)).toBe(
      'This token has made its 50 writes for today. Reads still work.',
    )
    const read = await client.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    await client.close()
    expect(read.isError).toBeFalsy()

    // The seeded writes carry what they wrote; this test's two calls do not.
    const rows = await rowsOf(token.id)
    const latest = rows.filter((r) => r.wroteKind === null)
    expect(latest.map((r) => [r.tool, r.outcome]).sort()).toEqual([
      ['get_record', 'answered'],
      ['propose_suggestion', 'limited'],
    ])
  })

  it('counts only the last 24 hours', async () => {
    const token = await mint('rested')
    await earlier(token, 50, new Date(Date.now() - 25 * 60 * 60 * 1000), {
      tool: 'propose_suggestion',
      wroteKind: 'proposal',
      wroteId: '00000000-0000-4000-8000-000000000002',
    })
    const client = await connect(token)
    const write = await client.callTool({
      name: 'propose_suggestion',
      arguments: {
        entity: fixture.companyId,
        patch: { location: { value: 'Oslo', refs: [], confidence: 0.6 } },
        rationale: 'A new day',
      },
    })
    await client.close()
    expect(write.isError).toBeFalsy()
  })
})
