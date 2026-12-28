import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  attributeEvent,
  company,
  entity,
  entitySpace,
  interaction,
  interactionEntity,
  link,
  mcpCall,
  note,
  objectDef,
  space,
} from '@spaces/db/schema'
import type { EntityValues } from '@spaces/db/schema'
import { holding } from '@spaces/db/schema/portfolio'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { createApiTokenProgram } from '#/lib/tokens/store'
import { handleMcpRequest } from './server'
import { toolRegistry } from './registry'
import type * as SensitivityFor from '@spaces/core/writes/ai/sensitivity-for'

/**
 * The external door's sensitivity gate, end to end through `handleMcpRequest`
 * with a real token: a read tool whose answer touches a record marked
 * sensitive — by its own flag or a space it is filed in — answers that the
 * record exists and nothing of what it read. Ask's in-process call is not
 * gated here.
 */

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => new Request('http://localhost/companies'),
}))

vi.mock('#/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}))

/** While on, every sensitivity read fails as a database outage would. */
const outage = vi.hoisted(() => ({ on: false }))

vi.mock('@spaces/core/writes/ai/sensitivity-for', async (importOriginal) => {
  const real = await importOriginal<typeof SensitivityFor>()
  return {
    ...real,
    sensitivityFor: (entityId: string) =>
      outage.on
        ? Effect.fail(new real.SensitivityReadFailed({ cause: 'outage' }))
        : real.sensitivityFor(entityId),
  }
})

const ENDPOINT = 'http://localhost/api/mcp'
const inProcess = (url: string | URL, init?: RequestInit) =>
  handleMcpRequest(new Request(url, init))

/** The SDK's client transport behind a plain `Transport` (see server.test). */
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

/** A client on a fresh token of the fixture user, and that token's id. */
async function connect(name: string) {
  const minted = await Effect.runPromise(
    createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name }),
  )
  const client = new Client({ name: 'sensitive-egress-test', version: '0' })
  await client.connect(
    relay(
      new StreamableHTTPClientTransport(new URL(ENDPOINT), {
        fetch: inProcess,
        requestInit: { headers: { authorization: `Bearer ${minted.token}` } },
      }),
    ),
  )
  return { client, tokenId: minted.id }
}

type Answer = { isError: boolean; text: string }

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  const result = await client.callTool({ name, arguments: args })
  const block = Array.isArray(result.content) ? result.content.at(0) : null
  if (!block || block.type !== 'text' || typeof block.text !== 'string')
    throw new Error('expected one text block')
  return { isError: result.isError === true, text: block.text }
}

// Invented words, each unique enough that finding it in an answer means the
// answer carried that row's content.
const SECRET = {
  company: 'Vantablack Orchards',
  value: 'Quillfeather lattice thesis',
  body: 'Marrowind bridge terms whispered',
  task: 'Ring Ostrander about the Halvorsen tranche',
  meeting: 'Corvane board pre-read',
}
const INHERITED = {
  space: 'Cloakroom Market',
  company: 'Driftless Kilns',
  value: 'Penumbral kiln margins',
}
const OPEN = {
  company: 'Brightwater Mills',
  value: 'Sunlit grain logistics',
  body: 'Thistledown pilot went well',
  task: 'Send Brightwater the diligence list',
}
/**
 * One word of each secret: a search snippet marks matches «like this», so a
 * whole phrase would slip past the check.
 */
const SECRET_STRINGS = [
  'Quillfeather',
  'Marrowind',
  'Ostrander',
  'Halvorsen',
  'Corvane',
  'Penumbral',
]

const fx = {
  secret: '',
  secretNote: '',
  secretHolding: '',
  inherited: '',
  cloakroom: '',
  open: '',
}

async function aCompany(
  name: string,
  values: EntityValues,
  sensitive = false,
  id?: string,
): Promise<string> {
  const companies = (
    await db
      .select({ id: objectDef.id })
      .from(objectDef)
      .where(eq(objectDef.slug, 'companies'))
  ).at(0)
  if (!companies) throw new Error('no companies object')
  const row = (
    await db
      .insert(entity)
      .values({
        kind: 'company',
        ...(id === undefined ? {} : { id }),
        canonicalName: name,
        objectId: companies.id,
        values,
        sensitive,
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('company not written')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

/** A shared note filed on `on`, as the note editor files one. */
async function aNoteOn(on: string, title: string, body: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: title })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('note not written')
  await db.insert(note).values({
    entityId: row.id,
    title,
    bodyMd: body,
    kind: 'note',
    authorId: FIXTURE_ACTOR.id,
    visibility: 'shared',
  })
  await db.insert(link).values({
    fromEntityId: row.id,
    toEntityId: on,
    relation: 'tagged_in',
    source: 'manual',
  })
  return row.id
}

async function aTaskAbout(
  about: string | ReadonlyArray<string>,
  content: string,
  doneAt?: Date,
) {
  const row = (
    await db
      .insert(task)
      .values({
        content,
        assigneeId: FIXTURE_ACTOR.id,
        createdBy: FIXTURE_ACTOR.id,
        ...(doneAt === undefined ? {} : { doneAt }),
      })
      .returning({ id: task.id })
  ).at(0)
  if (!row) throw new Error('task not written')
  for (const entityId of typeof about === 'string' ? [about] : about)
    await db.insert(taskEntity).values({ taskId: row.id, entityId })
}

/** A meeting today, linked to `records`. */
async function aMeetingWith(records: ReadonlyArray<string>, subject: string) {
  const row = (
    await db
      .insert(interaction)
      .values({
        kind: 'meeting',
        subject,
        occurredAt: new Date(`${today}T12:00:00.000Z`),
      })
      .returning({ id: interaction.id })
  ).at(0)
  if (!row) throw new Error('meeting not written')
  for (const entityId of records)
    await db
      .insert(interactionEntity)
      .values({ interactionId: row.id, entityId })
}

const today = new Date().toISOString().slice(0, 10)

beforeAll(async () => {
  fx.secret = await aCompany(
    SECRET.company,
    { description: SECRET.value },
    true,
  )
  fx.secretNote = await aNoteOn(fx.secret, 'Quiet call', SECRET.body)
  // A change on it, which list_changes names and withholds.
  await db.insert(attributeEvent).values({
    entityId: fx.secret,
    attrSlug: 'location',
    to: 'Ostrander Quay',
    actorType: 'user',
    actorId: FIXTURE_ACTOR.id,
  })
  await aTaskAbout(fx.secret, SECRET.task)
  const meeting = (
    await db
      .insert(interaction)
      .values({
        kind: 'meeting',
        subject: SECRET.meeting,
        occurredAt: new Date(`${today}T12:00:00.000Z`),
      })
      .returning({ id: interaction.id })
  ).at(0)
  if (!meeting) throw new Error('meeting not written')
  await db
    .insert(interactionEntity)
    .values({ interactionId: meeting.id, entityId: fx.secret })
  const held = (
    await db
      .insert(holding)
      .values({ companyId: fx.secret, openedAt: '2024-01-01' })
      .returning({ id: holding.id })
  ).at(0)
  if (!held) throw new Error('holding not written')
  fx.secretHolding = held.id

  const room = (
    await db
      .insert(entity)
      .values({
        kind: 'space',
        canonicalName: INHERITED.space,
        sensitive: true,
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!room) throw new Error('space not written')
  fx.cloakroom = room.id
  await db
    .insert(space)
    .values({ entityId: room.id, slug: 'cloakroom', path: 'cloakroom' })
  fx.inherited = await aCompany(INHERITED.company, {
    description: INHERITED.value,
  })
  await db
    .insert(entitySpace)
    .values({ entityId: fx.inherited, spaceId: room.id })

  fx.open = await aCompany(OPEN.company, { description: OPEN.value })
  await aNoteOn(fx.open, 'Pilot debrief', OPEN.body)
  await aTaskAbout(fx.open, OPEN.task)
})

const expectRefused = (answer: Answer, name: string) => {
  expect(answer.isError).toBe(true)
  expect(answer.text).toContain(name)
  expect(answer.text).toContain('sensitive')
  for (const secret of SECRET_STRINGS) expect(answer.text).not.toContain(secret)
}

describe('a read tool over MCP that touches a sensitive record', () => {
  it('get_record refuses the record, and a note filed on it, by name; an open record answers', async () => {
    const { client } = await connect('get-record')
    expectRefused(
      await call(client, 'get_record', { id: fx.secret }),
      SECRET.company,
    )
    expectRefused(
      await call(client, 'get_record', { id: fx.secretNote }),
      SECRET.company,
    )
    const open = await call(client, 'get_record', { id: fx.open })
    expect(open.isError).toBe(false)
    expect(open.text).toContain(OPEN.value)
    await client.close()
  })

  it('get_context refuses the record; an open one answers with its note', async () => {
    const { client } = await connect('get-context')
    expectRefused(
      await call(client, 'get_context', { entity: fx.secret }),
      SECRET.company,
    )
    const open = await call(client, 'get_context', { entity: fx.open })
    expect(open.isError).toBe(false)
    expect(open.text).toContain(OPEN.body)
    await client.close()
  })

  it('search_records refuses a hit on the record, a note filed on it or a task about it', async () => {
    const { client } = await connect('search')
    for (const query of [SECRET.company, SECRET.body, 'Ostrander Halvorsen'])
      expectRefused(
        await call(client, 'search_records', { query }),
        SECRET.company,
      )
    const open = await call(client, 'search_records', {
      query: 'Thistledown pilot',
    })
    expect(open.isError).toBe(false)
    expect(open.text).toContain('Thistledown')
    await client.close()
  })

  it('query_records refuses a page with the record on it; an open page answers', async () => {
    const { client } = await connect('query')
    const where = (value: string) => ({
      object: 'companies',
      conditions: { description: { op: 'contains', value } },
    })
    expectRefused(
      await call(client, 'query_records', where('Quillfeather')),
      SECRET.company,
    )
    const open = await call(client, 'query_records', where('Sunlit'))
    expect(open.isError).toBe(false)
    expect(open.text).toContain(fx.open)
    expect(open.text).toContain(OPEN.value)
    await client.close()
  })

  it('list_tasks refuses tasks about the record; tasks about an open one answer', async () => {
    const { client } = await connect('tasks')
    expectRefused(
      await call(client, 'list_tasks', { about: fx.secret }),
      SECRET.company,
    )
    const open = await call(client, 'list_tasks', { about: fx.open })
    expect(open.isError).toBe(false)
    expect(open.text).toContain(OPEN.task)
    await client.close()
  })

  it('refuses a record sensitive only by the space it is filed in, naming it', async () => {
    const { client } = await connect('inherited')
    for (const [name, args] of [
      ['get_record', { id: fx.inherited }],
      ['get_context', { entity: fx.inherited }],
    ] as const)
      expectRefused(await call(client, name, args), INHERITED.company)
    await client.close()
  })

  it('logs the refusal as refused, with the touched ids', async () => {
    const { client, tokenId } = await connect('logged')
    await call(client, 'get_record', { id: fx.secret })
    await client.close()
    const rows = await db
      .select({ outcome: mcpCall.outcome, touches: mcpCall.touches })
      .from(mcpCall)
      .where(and(eq(mcpCall.tokenId, tokenId), eq(mcpCall.tool, 'get_record')))
    expect(rows).toEqual([{ outcome: 'refused', touches: [fx.secret] }])
  })
})

describe('a task or meeting on an open record and a sensitive one', () => {
  // Ids chosen so each pair sorts both ways: a read that picks one record
  // per task by id order meets the open one first in one pair and the
  // sensitive one first in the other.
  const PAIRS = {
    openFirst: {
      open: '00000000-0000-4000-8000-0000000000a1',
      hushed: '00000000-0000-4000-8000-0000000000a2',
      done: 'Kestrelmoor handover finished',
    },
    hushedFirst: {
      open: '00000000-0000-4000-8000-0000000000b2',
      hushed: '00000000-0000-4000-8000-0000000000b1',
      done: 'Larkspur escrow closed',
    },
  }
  const SHARED = {
    task: 'Wexford dual cap table',
    meeting: 'Galloway joint teardown',
  }
  const WORDS = ['Wexford', 'Galloway', 'Kestrelmoor', 'Larkspur']

  beforeAll(async () => {
    for (const [key, pair] of Object.entries(PAIRS)) {
      await aCompany(`Open pair ${key}`, {}, false, pair.open)
      await aCompany(`Hushed pair ${key}`, {}, true, pair.hushed)
      await aTaskAbout([pair.open, pair.hushed], pair.done, new Date())
    }
    const { open, hushed } = PAIRS.openFirst
    await aTaskAbout([open, hushed], SHARED.task)
    await aMeetingWith([open, hushed], SHARED.meeting)
  })

  const expectQuiet = (answer: Answer) => {
    for (const word of WORDS) expect(answer.text).not.toContain(word)
  }

  it('get_context on the open record refuses, naming the sensitive one', async () => {
    const { client } = await connect('pair-context')
    const answer = await call(client, 'get_context', {
      entity: PAIRS.openFirst.open,
    })
    expect(answer.isError).toBe(true)
    expect(answer.text).toContain('Hushed pair openFirst')
    expectQuiet(answer)
    await client.close()
  })

  it('list_tasks and list_meetings about the open record refuse', async () => {
    const { client } = await connect('pair-agenda')
    const { open } = PAIRS.openFirst
    for (const [name, args] of [
      ['list_tasks', { about: open }],
      ['list_meetings', { whose: 'everyone', with: open }],
    ] as const) {
      const answer = await call(client, name, args)
      expect(answer.isError, name).toBe(true)
      expectQuiet(answer)
    }
    await client.close()
  })

  it('list_changes withholds a done task about both, whichever record sorts first', async () => {
    const { client } = await connect('pair-changes')
    for (const args of [
      { since: today },
      { since: today, record: PAIRS.openFirst.open },
      { since: today, record: PAIRS.hushedFirst.open },
    ]) {
      const answer = await call(client, 'list_changes', args)
      expect(answer.isError).toBe(false)
      expectQuiet(answer)
    }
    const one = await call(client, 'list_changes', {
      since: today,
      record: PAIRS.openFirst.open,
    })
    expect(one.text).toContain('Hushed pair openFirst is sensitive')
    await client.close()
  })
})

describe('a meeting alone on an open record and a sensitive one', () => {
  const ids = { open: '', hushed: '' }
  const SUBJECT = 'Tamarisk merger walkthrough'

  beforeAll(async () => {
    ids.open = await aCompany('Open by meeting', {})
    ids.hushed = await aCompany('Hushed by meeting', {}, true)
    await aMeetingWith([ids.open, ids.hushed], SUBJECT)
  })

  it('get_context on the open record refuses, naming the sensitive one', async () => {
    const { client } = await connect('meeting-only')
    const answer = await call(client, 'get_context', { entity: ids.open })
    expect(answer.isError).toBe(true)
    expect(answer.text).toContain('Hushed by meeting')
    expect(answer.text).not.toContain('Tamarisk')
    await client.close()
  })
})

describe('the gate itself', () => {
  it('lets a tool that names a sensitive record and withholds the rest answer', async () => {
    const { client } = await connect('changes')
    const answer = await call(client, 'list_changes', {
      since: today,
      record: fx.secret,
    })
    expect(answer.isError).toBe(false)
    expect(answer.text).toContain(SECRET.company)
    expect(answer.text).toContain('withheld')
    expect(answer.text).not.toContain('Ostrander')
    await client.close()
  })

  it('names at most five sensitive records and counts the rest', async () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7])
      await aCompany(`Hushed ${String(n)}`, { description: 'Gloamhush' }, true)
    const { client } = await connect('many')
    const answer = await call(client, 'query_records', {
      object: 'companies',
      conditions: { description: { op: 'contains', value: 'Gloamhush' } },
    })
    expect(answer.isError).toBe(true)
    expect(answer.text.match(/Hushed \d/g)).toHaveLength(5)
    expect(answer.text).toContain('and 2 more')
    expect(answer.text).not.toContain('Gloamhush')
    await client.close()
  })

  it('fails closed when sensitivity cannot be read, and logs it failed', async () => {
    const { client, tokenId } = await connect('outage')
    outage.on = true
    try {
      const answer = await call(client, 'get_record', { id: fx.open })
      expect(answer).toEqual({
        isError: true,
        text: 'The tool failed on the server',
      })
    } finally {
      outage.on = false
    }
    await client.close()
    const rows = await db
      .select({ outcome: mcpCall.outcome })
      .from(mcpCall)
      .where(eq(mcpCall.tokenId, tokenId))
    expect(rows).toEqual([{ outcome: 'failed' }])
  })
})

/**
 * Arguments that reach the sensitive fixtures, for every read tool. Keyed by
 * every read tool's name, so a new read tool fails the coverage test until
 * someone decides how to aim it at a sensitive record.
 */
const READ_ARGS = new Map<string, () => Record<string, unknown>>([
  ['get_context', () => ({ entity: fx.secret })],
  ['get_record', () => ({ id: fx.secretNote })],
  ['search_records', () => ({ query: SECRET.body })],
  ['query_records', () => ({ object: 'companies' })],
  ['portfolio_summary', () => ({})],
  ['holding_detail', () => ({ holdingId: fx.secretHolding })],
  ['list_registry', () => ({})],
  ['list_spaces', () => ({})],
  ['list_tasks', () => ({ whose: 'everyone' })],
  ['list_meetings', () => ({ whose: 'everyone', with: fx.secret })],
  ['list_changes', () => ({ since: today, record: fx.secret })],
  ['list_review', () => ({ record: fx.secret })],
  ['list_proposals', () => ({})],
])

const readTools = () =>
  toolRegistry.tools.filter((tool) => tool.writes === null)

describe('every read tool over MCP', () => {
  it('has arguments aimed at the sensitive record', () => {
    expect([...READ_ARGS.keys()].sort()).toEqual(
      readTools()
        .map((tool) => tool.name)
        .sort(),
    )
  })

  it('never answers a sensitive record’s content', async () => {
    const { client } = await connect('every-read')
    const leaks: Array<string> = []
    for (const tool of readTools()) {
      const args = READ_ARGS.get(tool.name)?.() ?? {}
      const answer = await call(client, tool.name, args)
      for (const secret of SECRET_STRINGS)
        if (answer.text.includes(secret)) leaks.push(`${tool.name}: ${secret}`)
    }
    await client.close()
    expect(leaks).toEqual([])
  })
})

describe('Ask’s in-process call', () => {
  it('is not gated by the door: the registry still answers the record', async () => {
    const answer = await Effect.runPromise(
      toolRegistry.call(
        'get_record',
        { userId: FIXTURE_ACTOR.id, proposer: { kind: 'ask', runId: null } },
        { id: fx.secret },
      ),
    )
    expect(JSON.stringify(answer.value)).toContain(SECRET.value)
    expect(answer.touches).toEqual([fx.secret])
  })
})
