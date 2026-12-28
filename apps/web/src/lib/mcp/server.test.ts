import { createHash } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { and, eq, isNull } from 'drizzle-orm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  company,
  entity,
  entitySpace,
  link,
  mandate,
  note,
  space,
} from '@spaces/db/schema'
import { holding, investment, mark } from '@spaces/db/schema/portfolio'
import { user } from '@spaces/db/schema/auth'
import { apiToken } from '@spaces/db/schema/tokens'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import {
  createApiTokenProgram,
  listApiTokensProgram,
  revokeApiTokenProgram,
} from '#/lib/tokens/store'
import { handleMcpRequest, mcpInstructions } from './server'
import { INSTRUCTIONS_MAX } from './instructions'
import { toolRegistry } from './registry'
import { searchAllHandler } from '#/lib/search/search-all-handler'
import { setMemberBannedHandler } from '#/lib/members/suspend'
import { createObjectProgram } from '@spaces/core/writes/attributes/object-registry'
import { createAttributeProgram } from '@spaces/core/writes/attributes/create'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'

/**
 * The MCP read surface, end to end: a real MCP client speaks
 * Streamable HTTP to `handleMcpRequest` (the `/api/mcp` route's whole body)
 * through an in-process fetch, with a token minted by the real store. The
 * browser session the palette and member handlers read is stubbed, so their
 * own handlers run for the comparisons.
 */

const session: { current: { id: string; role: string } | null } = {
  current: null,
}

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => new Request('http://localhost/companies'),
}))

vi.mock('#/lib/auth', () => ({
  auth: {
    api: {
      getSession: async () =>
        session.current ? { user: session.current } : null,
    },
  },
}))

const ENDPOINT = 'http://localhost/api/mcp'
const inProcess = (url: string | URL, init?: RequestInit) =>
  handleMcpRequest(new Request(url, init))

/**
 * The SDK's HTTP client transport, relayed through a plain `Transport`: its
 * `sessionId` getter reads `string | undefined`, which the interface's
 * optional `sessionId?: string` refuses under `exactOptionalPropertyTypes`.
 * The relay carries everything else across unchanged.
 */
function relay(inner: StreamableHTTPClientTransport): Transport {
  const outer: Transport = {
    start: () => inner.start(),
    send: (message, options) => inner.send(message, options),
    close: () => inner.close(),
    setProtocolVersion: (version) => inner.setProtocolVersion(version),
  }
  inner.onmessage = (message: JSONRPCMessage) => outer.onmessage?.(message)
  inner.onerror = (error) => outer.onerror?.(error)
  inner.onclose = () => outer.onclose?.()
  return outer
}

async function connect(token: string) {
  const client = new Client({ name: 'spa23-test', version: '0.0.0' })
  await client.connect(
    relay(
      new StreamableHTTPClientTransport(new URL(ENDPOINT), {
        fetch: inProcess,
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    ),
  )
  return client
}

/** The one text block a tool answers with. */
function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const block = Array.isArray(result.content) ? result.content.at(0) : null
  if (!block || block.type !== 'text' || typeof block.text !== 'string')
    throw new Error('expected one text block')
  return block.text
}

const mint = (userId: string, name: string) =>
  Effect.runPromise(createApiTokenProgram({ userId, name }))

/** Just enough of `McpRecord` to read the answer without asserting a type. */
const RecordShape = Schema.Struct({
  attributes: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.String,
      type: Schema.String,
    }),
  ),
  links: Schema.Array(
    Schema.Struct({
      direction: Schema.Literals(['in', 'out']),
      relation: Schema.String,
      entity: Schema.Struct({ id: Schema.String }),
    }),
  ),
})

/** `value` read as `shape`; a mismatch throws, naming what is off. */
const read = <T>(shape: Schema.Decoder<T>, value: unknown) =>
  Schema.decodeUnknownSync(shape)(value)

const TEAMMATE = {
  id: 'spa23-teammate',
  name: 'Teammate',
  email: 'spa23-teammate@spaces.test',
}

const fixture = {
  companyId: '',
  companyName: 'Orbital Composites',
  sharedNoteId: '',
  privateNoteId: '',
}

beforeAll(async () => {
  await db.insert(user).values(TEAMMATE)
  const co = await resolveEntity({
    kind: 'company',
    name: fixture.companyName,
    keys: { domain: 'orbital-composites.example' },
    source: { class: 'manual' },
  })
  fixture.companyId = co.entityId

  const mkNote = async (
    title: string,
    authorId: string,
    visibility: 'shared' | 'private',
  ) => {
    const [e] = await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: title })
      .returning({ id: entity.id })
    await db.insert(note).values({
      entityId: e.id,
      title,
      bodyMd: `${title} body`,
      kind: 'note',
      authorId,
      visibility,
      updatedAt: new Date('2026-09-01T00:00:00Z'),
    })
    await db.insert(link).values({
      fromEntityId: e.id,
      toEntityId: co.entityId,
      relation: 'mentions',
      source: 'manual',
    })
    return e.id
  }
  fixture.sharedNoteId = await mkNote(
    'Partner call',
    FIXTURE_ACTOR.id,
    'shared',
  )
  fixture.privateNoteId = await mkNote(
    'Private doubts about Orbital',
    FIXTURE_ACTOR.id,
    'private',
  )
})

afterEach(() => {
  vi.useRealTimers()
  session.current = null
})

describe('the token store', () => {
  it('shows the plaintext once and keeps only its sha256', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'Claude Desktop')
    expect(created.token).toMatch(/^spk_[A-Za-z0-9_-]{43}$/)
    expect(created.token.startsWith(created.prefix)).toBe(true)

    const row = (
      await db.select().from(apiToken).where(eq(apiToken.id, created.id))
    ).at(0)
    expect(row?.tokenHash).toBe(
      createHash('sha256').update(created.token).digest('hex'),
    )
    // No column of the stored row carries the plaintext.
    expect(JSON.stringify(row)).not.toContain(created.token)

    // The ledger never carries it either — not the token, not the hash.
    const listed = await Effect.runPromise(
      listApiTokensProgram(FIXTURE_ACTOR.id),
    )
    const mine = listed.find((t) => t.id === created.id)
    expect(mine).toBeDefined()
    expect(Object.keys(mine ?? {}).sort()).toEqual([
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
      'readOnly',
      'revokedAt',
      'scopes',
    ])
    expect(JSON.stringify(listed)).not.toContain(created.token)
  })

  it('refuses a nameless token and a revoke of somebody else’s', async () => {
    const nameless = await Effect.runPromiseExit(
      createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name: '   ' }),
    )
    expect(nameless._tag).toBe('Failure')

    const theirs = await mint(TEAMMATE.id, 'theirs')
    const exit = await Effect.runPromiseExit(
      revokeApiTokenProgram({ userId: FIXTURE_ACTOR.id, id: theirs.id }),
    )
    expect(exit._tag).toBe('Failure')
  })
})

describe('the endpoint refuses without a live token', () => {
  const listTools = (headers: Record<string, string>) =>
    handleMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      }),
    )

  it('answers 401 with no tool list to a missing, unknown or revoked token', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'soon revoked')
    await Effect.runPromise(
      revokeApiTokenProgram({ userId: FIXTURE_ACTOR.id, id: created.id }),
    )
    for (const headers of [
      {},
      { authorization: 'Bearer spk_not-a-real-token' },
      { authorization: 'Basic Zm9vOmJhcg==' },
      { authorization: `Bearer ${created.token}` },
    ]) {
      const res = await listTools(headers)
      expect(res.status).toBe(401)
      const body = await res.text()
      expect(body).not.toContain('get_context')
      expect(body).not.toContain('get_record')
    }
    await expect(connect(created.token)).rejects.toThrow()
  })

  it('answers a live token’s GET and DELETE 405 — stateless, no session', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'verbs')
    for (const method of ['GET', 'DELETE']) {
      const res = await handleMcpRequest(
        new Request(ENDPOINT, {
          method,
          headers: { authorization: `Bearer ${created.token}` },
        }),
      )
      expect(res.status).toBe(405)
    }
    // …and a missing token is still a 401 whatever the verb.
    const bare = await handleMcpRequest(new Request(ENDPOINT))
    expect(bare.status).toBe(401)
  })

  it('stamps last_used_at on a live token', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'used')
    const client = await connect(created.token)
    await client.close()
    const row = (
      await db
        .select({ lastUsedAt: apiToken.lastUsedAt })
        .from(apiToken)
        .where(eq(apiToken.id, created.id))
    ).at(0)
    expect(row?.lastUsedAt).toBeInstanceOf(Date)
  })
})

describe('an MCP client with a per-user token', () => {
  it('lists exactly its tools, with their input schemas', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'lister')
    const client = await connect(created.token)
    const { tools } = await client.listTools()
    await client.close()

    expect(tools.map((t) => t.name).sort()).toEqual([
      'create_task',
      'get_context',
      'get_record',
      'holding_detail',
      'list_changes',
      'list_meetings',
      'list_proposals',
      'list_registry',
      'list_review',
      'list_spaces',
      'list_tasks',
      'portfolio_summary',
      'propose_memory',
      'propose_suggestion',
      'query_records',
      'search_records',
      'write_note',
    ])
    const ctx = tools.find((t) => t.name === 'get_context')
    expect(Object.keys(ctx?.inputSchema.properties ?? {}).sort()).toEqual([
      'budget',
      'entity',
      'space',
      'task',
    ])
    expect(ctx?.inputSchema.required).toEqual(['entity'])
    const rec = tools.find((t) => t.name === 'get_record')
    expect(Object.keys(rec?.inputSchema.properties ?? {})).toEqual(['id'])
    expect(rec?.inputSchema.required).toEqual(['id'])
  })

  it('never lists Ask’s remember: a token cannot write anyone’s memory', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'no-remember')
    const client = await connect(created.token)
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.map((t) => t.name)).not.toContain('remember')
  })

  it('lists the registry table and calls every tool through toolRegistry.call, the door Ask uses too', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'registry')
    const client = await connect(created.token)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(
      toolRegistry.tools.map((t) => t.name),
    )
    const spy = vi.spyOn(toolRegistry, 'call')
    await client.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    await client.close()
    expect(spy).toHaveBeenCalledWith(
      'get_record',
      {
        userId: FIXTURE_ACTOR.id,
        proposer: { kind: 'token', tokenId: created.id },
      },
      { id: fixture.companyId },
    )
    spy.mockRestore()
  })

  it('never shows a second user the first user’s private note, through either tool', async () => {
    const author = await connect((await mint(FIXTURE_ACTOR.id, 'author')).token)
    const other = await connect((await mint(TEAMMATE.id, 'teammate')).token)
    const privateRef = `note:${fixture.privateNoteId}`
    const privateTitle = 'Private doubts about Orbital'

    // get_context on the company
    const authorCtx = textOf(
      await author.callTool({
        name: 'get_context',
        arguments: { entity: fixture.companyId },
      }),
    )
    expect(authorCtx).toContain(privateRef)
    const otherCtx = textOf(
      await other.callTool({
        name: 'get_context',
        arguments: { entity: fixture.companyId },
      }),
    )
    expect(otherCtx).toContain(`note:${fixture.sharedNoteId}`)
    expect(otherCtx).not.toContain(privateRef)
    expect(otherCtx).not.toContain(privateTitle)

    // get_record on the company: the link to the private note is not there
    const authorRec = textOf(
      await author.callTool({
        name: 'get_record',
        arguments: { id: fixture.companyId },
      }),
    )
    expect(authorRec).toContain(fixture.privateNoteId)
    const otherRecResult = await other.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    expect(otherRecResult.isError).not.toBe(true)
    const otherRec = textOf(otherRecResult)
    expect(otherRec).toContain(fixture.sharedNoteId)
    expect(otherRec).not.toContain(fixture.privateNoteId)
    expect(otherRec).not.toContain(privateTitle)

    // asked for directly — by id through both tools, and by name — the
    // private note does not exist for the teammate
    for (const call of [
      { name: 'get_record', arguments: { id: fixture.privateNoteId } },
      { name: 'get_context', arguments: { entity: fixture.privateNoteId } },
    ]) {
      const res = await other.callTool(call)
      expect(res.isError).toBe(true)
      expect(textOf(res)).not.toContain(privateTitle)
    }
    // By name, the refusal is the one any unknown name gets: it echoes only
    // what the teammate typed, and says nothing about whether it exists.
    const byName = await other.callTool({
      name: 'get_context',
      arguments: { entity: privateTitle },
    })
    expect(byName.isError).toBe(true)
    expect(textOf(byName)).toBe(`No record named "${privateTitle}"`)
    // …while its author reads it
    const own = await author.callTool({
      name: 'get_record',
      arguments: { id: fixture.privateNoteId },
    })
    expect(own.isError).not.toBe(true)
    expect(textOf(own)).toContain(privateTitle)

    await author.close()
    await other.close()
  })

  it('get_record is registry-shaped: object, attributes in registry order, links', async () => {
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'rec')).token)
    const rec: unknown = JSON.parse(
      textOf(
        await client.callTool({
          name: 'get_record',
          arguments: { id: fixture.companyId },
        }),
      ),
    )
    await client.close()
    expect(rec).toMatchObject({
      id: fixture.companyId,
      kind: 'company',
      name: fixture.companyName,
      mergedFrom: null,
      object: { slug: 'companies' },
    })
    const { attributes, links } = read(RecordShape, rec)
    expect(attributes.length).toBeGreaterThan(0)
    expect(attributes.every((a) => a.slug && a.name && a.type)).toBe(true)
    expect(links).toContainEqual(
      expect.objectContaining({
        direction: 'in',
        relation: 'mentions',
        entity: expect.objectContaining({ id: fixture.sharedNoteId }),
      }),
    )
  })
})

/**
 * The other two read tools. `search_records` is Cmd-K's search run
 * as the token's user, compared against the palette's own request half
 * (`searchAllHandler`, the `searchAll` server fn's body) under a stubbed
 * session; `list_registry` reads the registry on every call, so an object
 * made after the client connected is in the next answer.
 */
describe('SPA-28: search_records and list_registry', () => {
  const SUSPENDED = {
    id: 'spa28-suspended',
    name: 'Leaving Member',
    email: 'spa28-suspended@spaces.test',
  }
  const COOLING = 'Submersa Immersion Cooling'

  const HitsShape = Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      name: Schema.String,
      objectSlug: Schema.NullOr(Schema.String),
      matchedIn: Schema.String,
      rowKind: Schema.Literals(['entity', 'task']),
    }),
  )
  const RegistryShape = Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      singular: Schema.String,
      isSystem: Schema.Boolean,
      attributes: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          name: Schema.String,
          type: Schema.String,
          target: Schema.NullOr(Schema.String),
          options: Schema.Struct({
            options: Schema.optional(
              Schema.Array(Schema.Struct({ label: Schema.String })),
            ),
          }),
        }),
      ),
    }),
  )

  const call = async (
    client: Client,
    name: string,
    args: Record<string, string>,
  ): Promise<unknown> =>
    JSON.parse(textOf(await client.callTool({ name, arguments: args })))

  beforeAll(async () => {
    await db.insert(user).values(SUSPENDED)
    await resolveEntity({
      kind: 'company',
      name: COOLING,
      keys: { domain: 'submersa.example' },
      source: { class: 'manual' },
    })
  })

  it('lists both tools beside the SPA-23 two, with their input schemas', async () => {
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'l28')).token)
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'get_context',
        'get_record',
        'search_records',
        'list_registry',
      ]),
    )
    const search = tools.find((t) => t.name === 'search_records')
    expect(Object.keys(search?.inputSchema.properties ?? {}).sort()).toEqual([
      'object',
      'query',
      'space',
    ])
    expect(search?.inputSchema.required).toEqual(['query'])
    const registry = tools.find((t) => t.name === 'list_registry')
    expect(Object.keys(registry?.inputSchema.properties ?? {})).toEqual([
      'object',
    ])
    expect(registry?.inputSchema.required ?? []).toEqual([])
  })

  it('search_records answers exactly what Cmd-K answers the same user, lexical lanes with no embedding pin', async () => {
    // No pin: the semantic lane cannot join, and the tool is still there.
    expect(await Effect.runPromise(readEmbeddingPinProgram())).toBeNull()

    for (const who of [FIXTURE_ACTOR.id, TEAMMATE.id]) {
      const client = await connect((await mint(who, `search ${who}`)).token)
      session.current = { id: who, role: 'member' }
      for (const q of ['immersion cooling', 'orbital', 'Private doubts']) {
        const res = await client.callTool({
          name: 'search_records',
          arguments: { query: q },
        })
        expect(res.isError).not.toBe(true)
        // The palette's settled answer is its second wave; with no pin both
        // waves are the same lexical statement. The tool adds only each
        // hit's url, and its parent's.
        const palette = await searchAllHandler({ q, semantic: true })
        expect(
          JSON.parse(textOf(res), (key: string, value: unknown) =>
            key === 'url' ? undefined : value,
          ),
        ).toEqual(palette)
        expect(palette).toEqual(await searchAllHandler({ q }))
      }
      await client.close()
    }

    // …and the hits are real: the company by a word of its name.
    const client = await connect((await mint(FIXTURE_ACTOR.id, 's')).token)
    const hits = read(
      HitsShape,
      await call(client, 'search_records', { query: 'immersion cooling' }),
    )
    await client.close()
    expect(hits.at(0)).toMatchObject({
      name: COOLING,
      kind: 'company',
      objectSlug: 'companies',
      matchedIn: 'name',
    })
    expect(hits.every((h) => h.matchedIn !== 'semantic')).toBe(true)
  })

  it('search_records applies canRead as the token’s user: a teammate’s private note never comes back', async () => {
    const search = async (userId: string) => {
      const client = await connect((await mint(userId, 'canread')).token)
      const text = textOf(
        await client.callTool({
          name: 'search_records',
          arguments: { query: 'Private doubts about Orbital' },
        }),
      )
      await client.close()
      return text
    }
    expect(await search(FIXTURE_ACTOR.id)).toContain(fixture.privateNoteId)
    const theirs = await search(TEAMMATE.id)
    expect(theirs).not.toContain(fixture.privateNoteId)
    expect(theirs).not.toContain('Private doubts')
  })

  it('search_records narrows to one object by slug or name, and refuses an unknown one', async () => {
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'o')).token)
    const all = read(
      HitsShape,
      await call(client, 'search_records', { query: 'orbital' }),
    )
    // Unnarrowed, the company and its notes both come back…
    expect(all.some((h) => h.kind === 'note')).toBe(true)
    for (const object of ['companies', 'Company', 'COMPANIES']) {
      const narrowed = read(
        HitsShape,
        await call(client, 'search_records', { query: 'orbital', object }),
      )
      // …narrowed, only the company's object remains.
      expect(narrowed.map((h) => h.id)).toEqual([fixture.companyId])
    }
    const unknown = await client.callTool({
      name: 'search_records',
      arguments: { query: 'orbital', object: 'Spaceships' },
    })
    await client.close()
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('No object "Spaceships"')
    expect(textOf(unknown)).toContain('companies')
  })

  it('query_records is registered beside them, decoded at the boundary, and refuses an unknown slug by name', async () => {
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'q')).token)
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'query_records')
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      'conditions',
      'limit',
      'object',
      'offset',
      'sort',
    ])
    expect(tool?.inputSchema.required).toEqual(['object'])
    expect(tool?.description).toContain('never summarised')

    const answered = await client.callTool({
      name: 'query_records',
      arguments: {
        object: 'companies',
        conditions: { location: { op: 'empty' } },
        sort: { by: 'last_interaction', direction: 'desc' },
        limit: 5,
      },
    })
    expect(answered.isError).not.toBe(true)
    const body = read(
      Schema.Struct({
        object: Schema.String,
        total: Schema.Number,
        rows: Schema.Array(Schema.Struct({ id: Schema.String })),
      }),
      JSON.parse(textOf(answered)),
    )
    expect(body.object).toBe('companies')
    expect(body.rows.map((r) => r.id)).toContain(fixture.companyId)

    // The input schema at the boundary: an op the grammar has not got never reaches SQL.
    const badOp = await client.callTool({
      name: 'query_records',
      arguments: {
        object: 'companies',
        conditions: { location: { op: 'like', value: 'x' } },
      },
    })
    expect(badOp.isError).toBe(true)

    const unknown = await client.callTool({
      name: 'query_records',
      arguments: { object: 'companies', conditions: { warp_factor: 9 } },
    })
    await client.close()
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('No attribute "warp_factor"')
  })

  it('list_registry shows a custom object created after the client connected, with no restart', async () => {
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'reg')).token)
    const before = read(RegistryShape, await call(client, 'list_registry', {}))
    expect(before.map((o) => o.slug).slice(0, 3)).toEqual([
      'companies',
      'people',
      'deals',
    ])
    const companies = before.find((o) => o.slug === 'companies')
    expect(companies?.attributes.length).toBeGreaterThan(0)
    expect(before.some((o) => o.singular === 'Fund')).toBe(false)

    // The same connected client; the object is made after it connected.
    const fund = await Effect.runPromise(
      createObjectProgram({
        singular: 'Fund',
        plural: 'Funds',
        createdBy: FIXTURE_ACTOR.id,
      }),
    )
    const actor = { createdBy: FIXTURE_ACTOR.id, objectId: fund.id }
    await Effect.runPromise(
      createAttributeProgram({ ...actor, name: 'Vintage', type: 'number' }),
    )
    await Effect.runPromise(
      createAttributeProgram({
        ...actor,
        name: 'Strategy',
        type: 'select',
        options: [{ label: 'Venture' }, { label: 'Growth' }],
      }),
    )
    await Effect.runPromise(
      createAttributeProgram({
        ...actor,
        name: 'Anchor LP',
        type: 'record_reference',
        config: { targetKind: 'company' },
      }),
    )

    for (const object of ['Fund', 'funds']) {
      const after = read(
        RegistryShape,
        await call(client, 'list_registry', { object }),
      )
      expect(after).toHaveLength(1)
      expect(after.at(0)).toMatchObject({
        slug: 'funds',
        singular: 'Fund',
        isSystem: false,
      })
      const attrs = after.at(0)?.attributes ?? []
      expect(attrs.map((a) => [a.name, a.type])).toEqual([
        ['Vintage', 'number'],
        ['Strategy', 'select'],
        ['Anchor LP', 'record_reference'],
      ])
      expect(
        attrs
          .find((a) => a.name === 'Strategy')
          ?.options.options?.map((o) => o.label),
      ).toEqual(['Venture', 'Growth'])
      expect(attrs.find((a) => a.name === 'Anchor LP')?.target).toBe(
        'companies',
      )
    }
    const everything = read(
      RegistryShape,
      await call(client, 'list_registry', {}),
    )
    expect(everything.map((o) => o.slug)).toContain('funds')
    await client.close()
  })

  it('answers 401 on both tools once the token’s user is suspended from the workspace, and again once restored', async () => {
    const created = await mint(SUSPENDED.id, 'leaving')
    const client = await connect(created.token)
    const calls = [
      { name: 'search_records', arguments: { query: 'orbital' } },
      { name: 'list_registry', arguments: {} },
    ]
    for (const c of calls)
      expect((await client.callTool(c)).isError).not.toBe(true)

    // Settings → Members → Suspend access, through its real body.
    session.current = { id: FIXTURE_ACTOR.id, role: 'admin' }
    await setMemberBannedHandler({ userId: SUSPENDED.id, banned: true })

    // The connected client is refused on its very next call — every request
    // is authenticated afresh — and a bare request sees no tool at all.
    for (const c of calls) await expect(client.callTool(c)).rejects.toThrow()
    await client.close()
    for (const c of calls) {
      const res = await handleMcpRequest(
        new Request(ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${created.token}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: c,
          }),
        }),
      )
      expect(res.status).toBe(401)
      expect(await res.text()).toBe('{"error":"unauthorized"}')
    }
    await expect(connect(created.token)).rejects.toThrow()

    // Restoring access restores the same token; nothing was revoked.
    await setMemberBannedHandler({ userId: SUSPENDED.id, banned: false })
    const back = await connect(created.token)
    for (const c of calls)
      expect((await back.callTool(c)).isError).not.toBe(true)
    await back.close()
  })
})

describe('portfolio_summary and holding_detail over the wire', () => {
  /** One USD holding — $250,000 in, marked $600,000 — and a sensitive one. */
  async function seedHoldings() {
    const holdingOf = async (name: string, sensitive: boolean) => {
      const co = (
        await db
          .insert(entity)
          .values({ kind: 'company', canonicalName: name, sensitive })
          .returning({ id: entity.id })
      ).at(0)
      if (!co) throw new Error('company not written')
      await db.insert(company).values({ entityId: co.id })
      const h = (
        await db
          .insert(holding)
          .values({ companyId: co.id, openedAt: '2024-01-01' })
          .returning({ id: holding.id })
      ).at(0)
      if (!h) throw new Error('holding not written')
      await db.insert(investment).values({
        holdingId: h.id,
        date: '2024-01-15',
        amount: '250000.0000',
        currency: 'USD',
        instrument: 'priced',
      })
      await db.insert(mark).values({
        holdingId: h.id,
        date: '2025-01-15',
        fairValue: '600000.0000',
        currency: 'USD',
        basis: 'manual',
      })
      return h.id
    }
    return {
      open: await holdingOf('Wire Ledger', false),
      hushed: await holdingOf('Wire Hushed', true),
    }
  }

  it('are registered with their schemas and answer numbers, never strings, with no sensitive holding', async () => {
    const { open, hushed } = await seedHoldings()
    const client = await connect((await mint(FIXTURE_ACTOR.id, 'pf')).token)
    const { tools } = await client.listTools()
    const summaryTool = tools.find((t) => t.name === 'portfolio_summary')
    expect(Object.keys(summaryTool?.inputSchema.properties ?? {})).toEqual([
      'asOf',
    ])
    expect(summaryTool?.inputSchema.required ?? []).toEqual([])
    const detailTool = tools.find((t) => t.name === 'holding_detail')
    expect(
      Object.keys(detailTool?.inputSchema.properties ?? {}).sort(),
    ).toEqual(['asOf', 'holdingId'])
    expect(detailTool?.inputSchema.required).toEqual(['holdingId'])

    const summary = await client.callTool({
      name: 'portfolio_summary',
      arguments: { asOf: '2025-06-30' },
    })
    expect(summary.isError).not.toBe(true)
    const Figures = Schema.Struct({
      currency: Schema.String,
      invested: Schema.Number,
      value: Schema.Number,
      distributions: Schema.Number,
      tvpi: Schema.NullOr(Schema.Number),
      irr: Schema.NullOr(Schema.Number),
    })
    const book = read(
      Schema.Struct({
        baseCurrency: Schema.String,
        total: Figures,
        holdings: Schema.Array(
          Schema.Struct({
            holdingId: Schema.String,
            figures: Schema.NullOr(Figures),
          }),
        ),
      }),
      JSON.parse(textOf(summary)),
    )
    expect(book.holdings.map((h) => h.holdingId)).toEqual([open])
    expect(book.total).toEqual(
      expect.objectContaining({
        currency: 'USD',
        invested: 250_000,
        value: 600_000,
        distributions: 0,
        tvpi: 2.4,
      }),
    )
    expect(textOf(summary)).not.toContain('Wire Hushed')

    const ledger = await client.callTool({
      name: 'holding_detail',
      arguments: { holdingId: open },
    })
    expect(ledger.isError).not.toBe(true)
    const detail = read(
      Schema.Struct({
        investments: Schema.Array(Schema.Struct({ amount: Schema.Number })),
        marks: Schema.Array(Schema.Struct({ fairValue: Schema.Number })),
      }),
      JSON.parse(textOf(ledger)),
    )
    expect(detail.investments.map((i) => i.amount)).toEqual([250_000])
    expect(detail.marks.map((m) => m.fairValue)).toEqual([600_000])

    const refused = await client.callTool({
      name: 'holding_detail',
      arguments: { holdingId: hushed },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toBe(
      `No holding ${hushed} — portfolio_summary lists them`,
    )

    // The input schema at the boundary: a day that is not YYYY-MM-DD never reaches the loader.
    const badDay = await client.callTool({
      name: 'portfolio_summary',
      arguments: { asOf: 'last quarter' },
    })
    await client.close()
    expect(badDay.isError).toBe(true)
  })
})

describe('a read-only token', () => {
  it('does not list propose_suggestion, refuses a call to it, and answers a read', async () => {
    const created = await Effect.runPromise(
      createApiTokenProgram({
        userId: FIXTURE_ACTOR.id,
        name: 'reader',
        readOnly: true,
      }),
    )
    expect(created.readOnly).toBe(true)
    const client = await connect(created.token)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(
      toolRegistry.tools.filter((t) => t.writes === null).map((t) => t.name),
    )
    expect(tools.map((t) => t.name)).not.toContain('propose_suggestion')

    const spy = vi.spyOn(toolRegistry, 'call')
    const refused = await client.callTool({
      name: 'propose_suggestion',
      arguments: {
        entity: fixture.companyId,
        patch: {},
        rationale: 'a try',
      },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toBe('This token is read-only.')
    expect(spy).not.toHaveBeenCalled()

    const answered = await client.callTool({
      name: 'get_record',
      arguments: { id: fixture.companyId },
    })
    expect(answered.isError).toBeFalsy()
    await client.close()
    spy.mockRestore()
  })

  it('lists every tool to a token that may write', async () => {
    const created = await mint(FIXTURE_ACTOR.id, 'writer')
    expect(created.readOnly).toBe(false)
    const client = await connect(created.token)
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.map((t) => t.name)).toContain('propose_suggestion')
  })
})

describe('the note sent with initialize', () => {
  it('holds the mandate head and the top-level spaces, a sensitive one by name alone, and names only listed tools; a tools/call reads none of it', async () => {
    const [mandateNote] = await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Fund mandate' })
      .returning({ id: entity.id })
    await db.insert(note).values({
      entityId: mandateNote.id,
      title: 'Fund mandate',
      bodyMd: 'The memo text stays out of the note.',
      kind: 'note',
      authorId: FIXTURE_ACTOR.id,
      visibility: 'shared',
    })
    await db.insert(mandate).values({
      noteEntityId: mandateNote.id,
      stages: ['Seed', 'Series A'],
      geos: ['India'],
    })
    const [hidden] = await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: 'Quiet Market', sensitive: true })
      .returning({ id: entity.id })
    await db.insert(space).values({
      entityId: hidden.id,
      parentId: null,
      slug: 'quiet_market',
      path: 'quiet_market',
    })
    await db
      .insert(entitySpace)
      .values({ entityId: fixture.companyId, spaceId: hidden.id })
    const tops = await db
      .select({ name: entity.canonicalName })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(isNull(space.parentId), isNull(entity.archivedAt)))
    expect(tops.length).toBeGreaterThan(1)

    const spy = vi.spyOn(mcpInstructions, 'read')
    const created = await mint(FIXTURE_ACTOR.id, 'note reader')
    const client = await connect(created.token)
    expect(spy).toHaveBeenCalledTimes(1)
    const text = client.getInstructions() ?? ''
    expect(text.length).toBeGreaterThan(0)
    expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX)
    expect(text).toContain('Stages: Seed, Series A. Geos: India.')
    expect(text).not.toContain('memo text')
    const lines = text.split('\n')
    for (const { name } of tops)
      expect(
        lines.some((l) => l === name || l.startsWith(`${name} · `)),
        name,
      ).toBe(true)
    expect(lines).toContain('Quiet Market')
    expect(lines.some((l) => l.startsWith('Quiet Market ·'))).toBe(false)

    const { tools } = await client.listTools()
    const listed = tools.map((t) => t.name)
    for (const name of toolRegistry.tools.map((t) => t.name))
      if (new RegExp(`\\b${name}\\b`).test(text)) expect(listed).toContain(name)

    // Filed in Quiet Market, the company is sensitive now, so the call reads
    // something that touches no record.
    const answered = await client.callTool({
      name: 'list_registry',
      arguments: {},
    })
    expect(answered.isError).toBeFalsy()
    await client.close()
    // The listing and the call each built a server; neither read the note.
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})

describe('the protocol revision it speaks', () => {
  /** One JSON-RPC request over the wire, as a client of `version` sends it. */
  const post = (token: string, version: string | null, message: object) =>
    handleMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(version === null ? {} : { 'mcp-protocol-version': version }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
      }),
    )

  const initialize = (token: string, protocolVersion: string) =>
    post(token, null, {
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'version-probe', version: '0.0.0' },
      },
    })

  const Answer = Schema.Struct({
    result: Schema.Struct({ protocolVersion: Schema.String }),
  })
  const Listed = Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  })
  const Refused = Schema.Struct({
    error: Schema.Struct({ code: Schema.Number, message: Schema.String }),
  })

  /** The initialize-era versions, newest first; an SDK bump moves this on purpose. */
  const LEGACY = [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
    '2024-10-07',
  ]

  it('speaks exactly the versions its SDK supports', () => {
    expect([...SUPPORTED_PROTOCOL_VERSIONS]).toEqual(LEGACY)
  })

  it.each(LEGACY)(
    '%s: initialize is answered with it, and a tools/list under it answers',
    async (version) => {
      const { token } = await mint(FIXTURE_ACTOR.id, `client ${version}`)
      const hello = await initialize(token, version)
      expect(hello.status).toBe(200)
      expect(read(Answer, await hello.json()).result.protocolVersion).toBe(
        version,
      )
      const listed = await post(token, version, {
        method: 'tools/list',
        params: {},
      })
      expect(listed.status).toBe(200)
      expect(
        read(Listed, await listed.json()).result.tools.map((t) => t.name),
      ).toEqual(toolRegistry.tools.map((t) => t.name))
    },
  )

  it('2026-07-28: initialize is answered with 2025-11-25, the newest the SDK speaks', async () => {
    const { token } = await mint(FIXTURE_ACTOR.id, 'client 2026-07-28')
    const hello = await initialize(token, '2026-07-28')
    expect(hello.status).toBe(200)
    expect(read(Answer, await hello.json()).result.protocolVersion).toBe(
      '2025-11-25',
    )
  })

  it('2026-07-28: a request without initialize is a 400 a dual-era client reads as a server that needs initialize', async () => {
    const { token } = await mint(FIXTURE_ACTOR.id, 'modern client')
    const res = await post(token, '2026-07-28', {
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })
    expect(res.status).toBe(400)
    const { error } = read(Refused, await res.json())
    // Not a modern error (unsupported version -32022, header mismatch
    // -32020), which would claim the revision and stop the fallback.
    expect([-32022, -32020, -32021]).not.toContain(error.code)
    expect(error.message).toContain('2025-11-25')
  })

  it('marks every tool with every hint, read-only exactly when it writes nothing', async () => {
    const { token } = await mint(FIXTURE_ACTOR.id, 'annotations')
    const client = await connect(token)
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.length).toBe(toolRegistry.tools.length)
    for (const listed of tools) {
      const entry = toolRegistry.tools.find((t) => t.name === listed.name)
      expect(listed.title).toBe(entry?.title)
      expect(listed.annotations).toEqual({
        title: entry?.title,
        readOnlyHint: entry?.writes === null,
        destructiveHint: false,
        // A memory offer repeated while it waits answers the waiting one.
        idempotentHint:
          entry?.writes === null || listed.name === 'propose_memory',
        openWorldHint: false,
      })
    }
    expect(
      tools.find((t) => t.name === 'propose_suggestion')?.annotations
        ?.readOnlyHint,
    ).toBe(false)
  })
})
