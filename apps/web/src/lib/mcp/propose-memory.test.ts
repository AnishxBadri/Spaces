import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { entity, mcpCall, space, standingLine } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { acceptProgram } from '#/lib/ai/propose'
import { listInboxProgram } from '#/lib/inbox/queue'
import type { SuggestionItem } from '#/lib/inbox/queue'
import { createApiTokenProgram } from '#/lib/tokens/store'
import type { CreatedApiToken } from '#/lib/tokens/store'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { buildMcpServer } from './server'
import { toolRegistry } from './registry'

/**
 * `propose_memory`: an outside assistant offers a memory and never writes
 * one. The offer waits in Review, a personal one for the token's owner
 * alone; a person's accept writes it, signed by them, with the offer on the
 * line. A repeat while it waits answers the waiting offer and is no write.
 */

const tag = crypto.randomUUID().slice(0, 8)
const fixture = { companyId: '' }

beforeAll(async () => {
  const co = await resolveEntity({
    kind: 'company',
    name: `Memo Works ${tag}`,
    source: { class: 'manual' },
  })
  fixture.companyId = co.entityId
})

async function aMember(name: string, role = 'member'): Promise<string> {
  const row = (
    await db
      .insert(user)
      .values({
        id: `pm-${name.toLowerCase()}-${tag}`,
        name,
        email: `pm-${name.toLowerCase()}-${tag}@example.test`,
        role,
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('member not written')
  return row.id
}

async function aSpace(name: string): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `${name} ${tag}` })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('space not written')
  const slug = `pm${tag.replace(/-/g, '')}${name.toLowerCase()}`
  await db
    .insert(space)
    .values({ entityId: row.id, parentId: null, slug, path: slug })
  return row.id
}

const mint = (userId: string, name: string, readOnly = false) =>
  Effect.runPromise(createApiTokenProgram({ userId, name, readOnly }))

async function connect(userId: string, token: CreatedApiToken) {
  const server = buildMcpServer({
    id: userId,
    name: 'Propose memory',
    email: 'propose-memory@spaces.test',
    tokenId: token.id,
    scopes: [],
    readOnly: token.readOnly,
  })
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'propose-memory', version: '0.0.0' })
  await client.connect(clientSide)
  return client
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const block = Array.isArray(result.content) ? result.content.at(0) : null
  if (!block || block.type !== 'text' || typeof block.text !== 'string')
    throw new Error('expected one text block')
  return block.text
}

/** The offer a call answered with. */
const offerOf = (
  result: Awaited<ReturnType<Client['callTool']>>,
): {
  offerId: string
  for: string
  seenBy: string
  alreadyOffered: boolean
} => {
  expect(result.isError).toBeFalsy()
  const parsed: unknown = JSON.parse(textOf(result))
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('offerId' in parsed) ||
    typeof parsed.offerId !== 'string' ||
    !('for' in parsed) ||
    typeof parsed.for !== 'string' ||
    !('seenBy' in parsed) ||
    typeof parsed.seenBy !== 'string' ||
    !('alreadyOffered' in parsed) ||
    typeof parsed.alreadyOffered !== 'boolean'
  )
    throw new Error(`not an offer: ${textOf(result)}`)
  return {
    offerId: parsed.offerId,
    for: parsed.for,
    seenBy: parsed.seenBy,
    alreadyOffered: parsed.alreadyOffered,
  }
}

/** Every open offer the viewer's Review lists, by id. */
const reviewItems = async (
  viewer: string,
): Promise<Map<string, SuggestionItem>> => {
  const rows = await Effect.runPromise(
    listInboxProgram({ record: null, viewer }),
  )
  return new Map(
    rows.flatMap((row) =>
      row.kind === 'suggestion'
        ? row.suggestions.map((s) => [s.id, s] as const)
        : [],
    ),
  )
}

const linesOf = (tokenId: string) =>
  db.select().from(mcpCall).where(eq(mcpCall.tokenId, tokenId))

describe('propose_memory for me', () => {
  it('puts one card in its owner’s Review alone; accepting writes their memory, which get_context then returns', async () => {
    const owner = FIXTURE_ACTOR.id
    const bo = await aMember('Bo', 'admin')
    const token = await mint(owner, `Claude ${tag}`)
    const client = await connect(owner, token)
    const text = `We never lead rounds above five million ${tag}.`

    const offer = offerOf(
      await client.callTool({
        name: 'propose_memory',
        arguments: {
          text,
          for: 'me',
          because: 'They said: remember we never lead above five million.',
        },
      }),
    )
    expect(offer.for).toBe('Only me')
    expect(offer.seenBy).toContain('Only you')
    expect(offer.alreadyOffered).toBe(false)

    // Nothing is remembered yet.
    const before = await db
      .select()
      .from(standingLine)
      .where(eq(standingLine.text, text))
    expect(before).toEqual([])

    const mine = await reviewItems(owner)
    const card = mine.get(offer.offerId)
    expect(card).toMatchObject({
      kind: 'guidance_line',
      rationale: 'They said: remember we never lead above five million.',
      origin: { via: 'mcp', token: `Claude ${tag}` },
    })
    expect((await reviewItems(bo)).has(offer.offerId)).toBe(false)

    const accepted = await Effect.runPromise(
      acceptProgram(offer.offerId, { type: 'user', id: owner }),
    )
    if (accepted.kind !== 'guidance_line') throw new Error('expected memory')
    const line = (
      await db
        .select()
        .from(standingLine)
        .where(eq(standingLine.id, accepted.lineId))
    ).at(0)
    expect(line).toMatchObject({
      text,
      userId: owner,
      spaceId: null,
      createdBy: owner,
      suggestionId: offer.offerId,
    })

    const context = await client.callTool({
      name: 'get_context',
      arguments: { entity: fixture.companyId },
    })
    await client.close()
    expect(textOf(context)).toContain(`Memory · yours: ${text}`)
  })

  it('is listed by list_proposals for the token that offered it, by its sentence', async () => {
    const token = await mint(FIXTURE_ACTOR.id, `Lister ${tag}`)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const offer = offerOf(
      await client.callTool({
        name: 'propose_memory',
        arguments: {
          text: `Write amounts in dollars ${tag}.`,
          for: 'me',
          because: 'They asked for dollars.',
        },
      }),
    )
    const listed = await client.callTool({
      name: 'list_proposals',
      arguments: {},
    })
    await client.close()
    const answer: unknown = JSON.parse(textOf(listed))
    expect(answer).toMatchObject({
      proposals: [
        {
          id: offer.offerId,
          kind: 'guidance_line',
          proposed: `Remember for you: "Write amounts in dollars ${tag}."`,
          record: null,
          status: 'open',
        },
      ],
    })
  })
})

describe('propose_memory for the fund or a space', () => {
  it('puts a card every member sees, and one member’s accept writes the fund’s memory signed by them', async () => {
    const bo = await aMember('Cy')
    const token = await mint(FIXTURE_ACTOR.id, `Fund ${tag}`)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const text = `Lead only at seed ${tag}.`
    const offer = offerOf(
      await client.callTool({
        name: 'propose_memory',
        arguments: { text, for: 'fund', because: 'They said so.' },
      }),
    )
    await client.close()
    expect(offer.for).toBe('The fund')
    expect(offer.seenBy).toContain('Every member')
    expect((await reviewItems(FIXTURE_ACTOR.id)).has(offer.offerId)).toBe(true)
    expect((await reviewItems(bo)).has(offer.offerId)).toBe(true)

    const accepted = await Effect.runPromise(
      acceptProgram(offer.offerId, { type: 'user', id: bo }),
    )
    if (accepted.kind !== 'guidance_line') throw new Error('expected memory')
    const line = (
      await db
        .select()
        .from(standingLine)
        .where(eq(standingLine.id, accepted.lineId))
    ).at(0)
    expect(line).toMatchObject({
      text,
      userId: null,
      spaceId: null,
      createdBy: bo,
      suggestionId: offer.offerId,
    })
  })

  it('names a space by its exact name, and refuses an unknown one by name', async () => {
    const storage = await aSpace('Storage')
    const token = await mint(FIXTURE_ACTOR.id, `Space ${tag}`)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const offer = offerOf(
      await client.callTool({
        name: 'propose_memory',
        arguments: {
          text: 'Utility-scale only.',
          for: `Storage ${tag}`,
          because: 'They said so.',
        },
      }),
    )
    expect(offer.for).toBe(`Storage ${tag}`)
    expect(
      (await reviewItems(FIXTURE_ACTOR.id)).get(offer.offerId),
    ).toBeDefined()
    const row = (
      await Effect.runPromise(
        listInboxProgram({ record: storage, viewer: FIXTURE_ACTOR.id }),
      )
    ).find((r) => r.kind === 'suggestion')
    expect(row?.kind === 'suggestion' ? row.record.id : null).toBe(storage)

    const unknown = await client.callTool({
      name: 'propose_memory',
      arguments: {
        text: 'Anything.',
        for: `Nowhere ${tag}`,
        because: 'They said so.',
      },
    })
    await client.close()
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toBe(`No space "Nowhere ${tag}"`)
  })
})

describe('propose_memory’s rules', () => {
  it('answers a repeat with the open offer, writes nothing, and logs it as no write', async () => {
    const token = await mint(FIXTURE_ACTOR.id, `Repeat ${tag}`)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const call = (text: string) =>
      client.callTool({
        name: 'propose_memory',
        arguments: { text, for: 'fund', because: 'They said so.' },
      })
    const first = offerOf(await call(`Never bridge ${tag}.`))
    const again = offerOf(await call(`  never BRIDGE ${tag}.  `))
    await client.close()
    expect(again.offerId).toBe(first.offerId)
    expect(again.alreadyOffered).toBe(true)

    const items = [...(await reviewItems(FIXTURE_ACTOR.id)).values()].filter(
      (s) =>
        s.kind === 'guidance_line' &&
        JSON.stringify(s.payload).includes(`Never bridge ${tag}.`),
    )
    expect(items.map((s) => s.id)).toEqual([first.offerId])

    const log = await linesOf(token.id)
    expect(
      log
        .map((l) => ({ outcome: l.outcome, wroteId: l.wroteId }))
        .sort((a, b) => String(a.wroteId).localeCompare(String(b.wroteId))),
    ).toEqual(
      [
        { outcome: 'answered', wroteId: first.offerId },
        { outcome: 'answered', wroteId: null },
      ].sort((a, b) => String(a.wroteId).localeCompare(String(b.wroteId))),
    )
  })

  it('refuses a text over the limit with its length', async () => {
    const token = await mint(FIXTURE_ACTOR.id, `Long ${tag}`)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const long = await client.callTool({
      name: 'propose_memory',
      arguments: { text: 'x'.repeat(401), for: 'me', because: 'Long.' },
    })
    await client.close()
    expect(long.isError).toBe(true)
    expect(textOf(long)).toContain('text is 401 characters')
  })

  it('is not listed to a read-only token, and Ask does not have it', async () => {
    const token = await mint(FIXTURE_ACTOR.id, `Reader ${tag}`, true)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.map((t) => t.name)).not.toContain('propose_memory')
    expect(toolRegistry.tools.map((t) => t.name)).toContain('propose_memory')
    expect(toolRegistry.askTools.map((t) => t.name)).not.toContain(
      'propose_memory',
    )
  })
})
