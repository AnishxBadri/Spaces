import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { mcpCall, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { task, taskEntity } from '@spaces/db/schema/tasks'
import { user } from '@spaces/db/schema/auth'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { createApiTokenProgram } from '#/lib/tokens/store'
import type { CreatedApiToken } from '#/lib/tokens/store'
import { listRecordNotesProgram } from '#/lib/notes/list-record'
import { recordTimelineProgram } from '#/lib/timeline/record'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { buildMcpServer } from './server'
import { ASK_TOOLS, toolRegistry } from './registry'

/**
 * `create_task` and `write_note`: an assistant on a token writes a task and
 * a note directly, as the token's owner, with the token on the row and on
 * a History line on each record it is about. The note is born private.
 * Both count toward the token's daily writes, and neither is a read-only
 * token's or Ask's.
 */

const tag = crypto.randomUUID().slice(0, 8)
const COMPANY = `Data Room Labs ${tag}`
const fixture = { companyId: '', otherMember: '' }

beforeAll(async () => {
  const co = await resolveEntity({
    kind: 'company',
    name: COMPANY,
    source: { class: 'manual' },
  })
  fixture.companyId = co.entityId
  const other = (
    await db
      .insert(user)
      .values({
        id: `dw-other-${tag}`,
        name: `Other ${tag}`,
        email: `dw-other-${tag}@example.test`,
      })
      .returning({ id: user.id })
  ).at(0)
  if (!other) throw new Error('member not written')
  fixture.otherMember = other.id
})

const mint = (userId: string, name: string, readOnly = false) =>
  Effect.runPromise(createApiTokenProgram({ userId, name, readOnly }))

async function connect(userId: string, token: CreatedApiToken) {
  const server = buildMcpServer({
    id: userId,
    name: 'Direct writes',
    email: 'direct-writes@spaces.test',
    tokenId: token.id,
    scopes: [],
    readOnly: token.readOnly,
  })
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'direct-writes', version: '0.0.0' })
  await client.connect(clientSide)
  return client
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const block = Array.isArray(result.content) ? result.content.at(0) : null
  if (!block || block.type !== 'text' || typeof block.text !== 'string')
    throw new Error('expected one text block')
  return block.text
}

/** The answer's fields, from its JSON. */
function answerOf(
  result: Awaited<ReturnType<Client['callTool']>>,
): Record<string, unknown> {
  expect(result.isError, textOf(result)).toBeFalsy()
  const parsed: unknown = JSON.parse(textOf(result))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error(`not an object: ${textOf(result)}`)
  return Object.fromEntries(Object.entries(parsed))
}

const idOf = (answer: Record<string, unknown>): string => {
  const id = answer.id
  if (typeof id !== 'string') throw new Error('no id in the answer')
  return id
}

/** `n` earlier writes for a token, an hour ago. */
const earlierWrites = (token: CreatedApiToken, n: number) =>
  db.insert(mcpCall).values(
    Array.from({ length: n }, () => ({
      tokenId: token.id,
      userId: FIXTURE_ACTOR.id,
      tool: 'propose_suggestion',
      outcome: 'answered' as const,
      wroteKind: 'proposal' as const,
      wroteId: '00000000-0000-4000-8000-000000000003',
      at: new Date(Date.now() - 60 * 60 * 1000),
      durationMs: 1,
    })),
  )

/** The History rows on the company for one verb. */
const historyOf = async (verb: string) => {
  const items = await Effect.runPromise(
    recordTimelineProgram(fixture.companyId, { id: FIXTURE_ACTOR.id }),
  )
  return items.flatMap((i) =>
    i.type === 'macro' && i.verb === verb ? [i] : [],
  )
}

describe('create_task', () => {
  it('creates the task for the token’s owner, about a company named, with the token on it and one History line', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'Claude Desktop')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const answer = answerOf(
      await client.callTool({
        name: 'create_task',
        arguments: {
          text: '  Chase the data room  ',
          due: '2027-01-08',
          about: [COMPANY.toUpperCase()],
        },
      }),
    )
    await client.close()
    const id = idOf(answer)
    expect(answer).toMatchObject({
      text: 'Chase the data room',
      due: '2027-01-08',
      about: [{ id: fixture.companyId, name: COMPANY }],
    })
    expect(answer.url).toMatch(new RegExp(`/tasks\\?task=${id}$`))

    const row = (await db.select().from(task).where(eq(task.id, id))).at(0)
    expect(row).toMatchObject({
      content: 'Chase the data room',
      dueDate: '2027-01-08',
      assigneeId: FIXTURE_ACTOR.id,
      createdBy: FIXTURE_ACTOR.id,
      viaTokenId: token.id,
    })
    const links = await db
      .select({ entityId: taskEntity.entityId })
      .from(taskEntity)
      .where(eq(taskEntity.taskId, id))
    expect(links).toEqual([{ entityId: fixture.companyId }])

    const lines = (await historyOf('task.created')).filter(
      (i) => i.via === 'Claude Desktop',
    )
    expect(lines).toHaveLength(1)
    expect(lines.at(0)?.actorName).toBe(FIXTURE_ACTOR.name)

    const logged = await db
      .select()
      .from(mcpCall)
      .where(eq(mcpCall.tokenId, token.id))
    expect(
      logged.map((r) => [r.tool, r.outcome, r.wroteKind, r.wroteId]),
    ).toEqual([['create_task', 'answered', 'task', id]])
    expect(logged.at(0)?.touches).toEqual([fixture.companyId])
  })

  it('assigns a member named by email, and refuses one nobody is', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'assigning')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const answer = answerOf(
      await client.callTool({
        name: 'create_task',
        arguments: {
          text: 'Read the deck',
          assignee: `DW-OTHER-${tag}@example.test`,
        },
      }),
    )
    const nobody = await client.callTool({
      name: 'create_task',
      arguments: { text: 'Read the deck', assignee: 'nobody@example.test' },
    })
    await client.close()
    const row = (
      await db
        .select()
        .from(task)
        .where(eq(task.id, idOf(answer)))
    ).at(0)
    expect(row?.assigneeId).toBe(fixture.otherMember)
    expect(row?.createdBy).toBe(FIXTURE_ACTOR.id)
    expect(nobody.isError).toBe(true)
    expect(textOf(nobody)).toBe(
      'No member is named or has the email "nobody@example.test"',
    )
  })
})

describe('write_note', () => {
  it('writes a private note filed under a company, with the token on it and one History line', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'Claude Desktop')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const title = `What we discussed ${tag}`
    const answer = answerOf(
      await client.callTool({
        name: 'write_note',
        arguments: {
          title,
          body: '## Next steps\n\n- Ask for the cohort data',
          about: COMPANY,
        },
      }),
    )
    const id = idOf(answer)
    expect(answer).toMatchObject({
      title,
      filedUnder: { id: fixture.companyId, name: COMPANY, kind: 'company' },
    })
    expect(answer.url).toMatch(new RegExp(`/notes/${id}$`))

    const row = (await db.select().from(note).where(eq(note.entityId, id))).at(
      0,
    )
    expect(row).toMatchObject({
      title,
      authorId: FIXTURE_ACTOR.id,
      visibility: 'private',
      viaTokenId: token.id,
    })
    expect(row?.bodyMd).toContain('Ask for the cohort data')

    // get_record names the token the note came through.
    const record = answerOf(
      await client.callTool({ name: 'get_record', arguments: { id } }),
    )
    // The owner finds it, so another member's search below is no empty pass.
    const ownSearch = await client.callTool({
      name: 'search_records',
      arguments: { query: title },
    })
    const ownContext = await client.callTool({
      name: 'get_context',
      arguments: { entity: fixture.companyId },
    })
    await client.close()
    expect(record.via).toEqual({ tokenId: token.id, name: 'Claude Desktop' })
    expect(textOf(ownSearch)).toContain(id)
    expect(textOf(ownContext)).toContain(id)

    const lines = await db
      .select()
      .from(activity)
      .where(
        and(eq(activity.verb, 'note.created'), eq(activity.objectEntityId, id)),
      )
    expect(lines).toHaveLength(1)
    expect(lines.at(0)?.subjectEntityId).toBe(fixture.companyId)
    const shown = (await historyOf('note.created')).filter(
      (i) => i.id === lines.at(0)?.id,
    )
    expect(shown.map((i) => i.via)).toEqual(['Claude Desktop'])

    // The owner reads it on the record; another member does not.
    const mine = await Effect.runPromise(
      listRecordNotesProgram(FIXTURE_ACTOR.id, fixture.companyId),
    )
    expect(mine.filed.map((n) => n.id)).toContain(id)
    const theirs = await Effect.runPromise(
      listRecordNotesProgram(fixture.otherMember, fixture.companyId),
    )
    expect(theirs.filed.map((n) => n.id)).not.toContain(id)

    const otherToken = await mint(fixture.otherMember, 'another member')
    const other = await connect(fixture.otherMember, otherToken)
    const context = await other.callTool({
      name: 'get_context',
      arguments: { entity: fixture.companyId },
    })
    const search = await other.callTool({
      name: 'search_records',
      arguments: { query: title },
    })
    const direct = await other.callTool({
      name: 'get_record',
      arguments: { id },
    })
    await other.close()
    expect(context.isError).toBeFalsy()
    expect(textOf(context)).not.toContain(id)
    expect(textOf(context)).not.toContain('cohort data')
    expect(search.isError).toBeFalsy()
    expect(textOf(search)).not.toContain(id)
    expect(direct.isError).toBe(true)
  })

  it('refuses a note with no record or space to file it under, and writes nothing', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'unfiled')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const result = await client.callTool({
      name: 'write_note',
      arguments: { title: 'Loose', body: 'Nowhere to go' },
    })
    await client.close()
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'A note needs a record or a space to be filed under.',
    )
    const written = await db
      .select({ id: note.entityId })
      .from(note)
      .where(eq(note.viaTokenId, token.id))
    expect(written).toEqual([])
    const logged = await db
      .select()
      .from(mcpCall)
      .where(eq(mcpCall.tokenId, token.id))
    expect(logged.map((r) => [r.outcome, r.wroteKind])).toEqual([
      ['refused', null],
    ])
  })

  it('refuses a body over 20,000 characters with its length', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'long')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const result = await client.callTool({
      name: 'write_note',
      arguments: { title: 'Long', body: 'x'.repeat(20_001), about: COMPANY },
    })
    await client.close()
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(
      'body is 20001 characters; keep it to 20000 or fewer',
    )
  })
})

describe('the token’s day', () => {
  it.each([
    ['create_task', { text: 'One too many' }],
    ['write_note', { title: 'One too many', body: 'x', about: COMPANY }],
  ] as const)('refuses the 51st write when it is %s', async (name, args) => {
    const token = await mint(FIXTURE_ACTOR.id, `full ${name}`)
    await earlierWrites(token, 50)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const result = await client.callTool({ name, arguments: args })
    await client.close()
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'This token has made its 50 writes for today. Reads still work.',
    )
    const tasks = await db
      .select({ id: task.id })
      .from(task)
      .where(eq(task.viaTokenId, token.id))
    const notes = await db
      .select({ id: note.entityId })
      .from(note)
      .where(eq(note.viaTokenId, token.id))
    expect([...tasks, ...notes]).toEqual([])
  })

  it('counts a task and a note as one write each', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'counted')
    await earlierWrites(token, 48)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const first = await client.callTool({
      name: 'create_task',
      arguments: { text: 'Forty-nine' },
    })
    const second = await client.callTool({
      name: 'write_note',
      arguments: { title: 'Fifty', body: 'x', about: COMPANY },
    })
    const third = await client.callTool({
      name: 'create_task',
      arguments: { text: 'Fifty-one' },
    })
    await client.close()
    expect(first.isError).toBeFalsy()
    expect(second.isError).toBeFalsy()
    expect(third.isError).toBe(true)
  })
})

describe('who has the two tools', () => {
  it('a read-only token lists neither, and is refused both', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'reader', true)
    const client = await connect(FIXTURE_ACTOR.id, token)
    const names = (await client.listTools()).tools.map((t) => t.name)
    const refused = await client.callTool({
      name: 'create_task',
      arguments: { text: 'Not allowed' },
    })
    await client.close()
    expect(names).not.toContain('create_task')
    expect(names).not.toContain('write_note')
    expect(names).toContain('get_record')
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toBe('This token is read-only.')
  })

  it('a writing token lists both, and Ask has neither', async () => {
    const token = await mint(FIXTURE_ACTOR.id, 'writer')
    const client = await connect(FIXTURE_ACTOR.id, token)
    const names = (await client.listTools()).tools.map((t) => t.name)
    await client.close()
    expect(names).toEqual(expect.arrayContaining(['create_task', 'write_note']))
    const ask = ASK_TOOLS.map((t) => t.name)
    expect(ask).not.toContain('create_task')
    expect(ask).not.toContain('write_note')
    const exit = await Effect.runPromiseExit(
      toolRegistry.call(
        'create_task',
        { userId: FIXTURE_ACTOR.id, proposer: { kind: 'ask', runId: null } },
        { text: 'From Ask' },
      ),
    )
    expect(exit._tag).toBe('Failure')
  })
})
