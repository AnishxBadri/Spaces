import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  accountConnection,
  integration,
  interaction,
  interactionEntity,
  note,
} from '@spaces/db/schema'
import { renderMessage } from '@spaces/sdk/testing'
import type { FakeGmailMessage } from '@spaces/sdk/testing'
import { truncateAndReseed } from '#/test/reseed'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { fileArrivalProgram } from './file'
import { arrivalFromSource } from './message'
import { logSyncedEmailProgram } from './synced'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A mail sent from this workspace that another lane filed before the
 * mailbox's own sent copy came back: the copy is a duplicate, and it still
 * leaves the minted id on the held row, since the send finds its row by it.
 */

const HOUR = 3_600_000
const OWNER_ADDRESS = 'quill@fund.example'
const MINTED = 'spaces-5b8d2f10-all@fund.example'

let mailbox = { integrationId: '', connectionId: '' }
let forwarding = ''

beforeEach(async () => {
  await truncateAndReseed()
  const connection = (
    await db
      .insert(accountConnection)
      .values({
        userId: FIXTURE_ACTOR.id,
        provider: 'google',
        product: 'gmail',
        externalEmail: OWNER_ADDRESS,
        tokensEnc: Buffer.from('never read'),
        scopes: ['openid', 'email', 'gmail.readonly'],
        createdAt: new Date(Date.now() - HOUR),
      })
      .returning({ id: accountConnection.id })
  ).at(0)
  if (!connection) throw new Error('no connection')
  const synced = (
    await db
      .insert(integration)
      .values({
        capabilityId: 'gmail',
        version: '0.1.0',
        enabled: true,
        connectionId: connection.id,
      })
      .returning({ id: integration.id })
  ).at(0)
  if (!synced) throw new Error('no integration')
  mailbox = { integrationId: synced.id, connectionId: connection.id }
  const core = (
    await db
      .insert(integration)
      .values({ capabilityId: 'core.mailbox', version: '1', enabled: true })
      .returning({ id: integration.id })
  ).at(0)
  if (!core) throw new Error('no core mailbox')
  forwarding = core.id
})

/** The copy Gmail keeps of a mail sent here: Gmail's Message-ID, the minted one beside it. */
const sentCopy = (minted: string | null = MINTED): FakeGmailMessage => ({
  id: `m-${randomUUID().slice(0, 8)}`,
  labelIds: ['SENT'],
  receivedAt: Date.now() - 10 * 60_000,
  messageId: `gm-${randomUUID().slice(0, 8)}@mail.gmail.com`,
  from: `Quill <${OWNER_ADDRESS}>`,
  to: ['Orla Vance <orla@brindle-cap.example>'],
  cc: ['deals@fund.example'],
  subject: 'Brindle term sheet',
  body: 'Orla, the redlines are in.',
  headers: minted === null ? {} : { 'X-Spaces-Message-Id': `<${minted}>` },
})

/** The mailbox's own sync of its sent copy. */
const syncCopy = (m: FakeGmailMessage) =>
  Effect.runPromise(
    logSyncedEmailProgram(
      { integrationId: mailbox.integrationId },
      {
        providerMessageId: m.id,
        raw: Buffer.from(renderMessage(m)),
        receivedAt: new Date(m.receivedAt),
        labels: ['Sent'],
      },
    ),
  )

/** The fund's forwarding mailbox, copied on the same mail and polled on its own. */
const fileForwarded = async (m: FakeGmailMessage) => {
  const arrival = await arrivalFromSource(renderMessage(m), {
    mailboxAddress: 'deals@fund.example',
    receivedAt: new Date(m.receivedAt),
  })
  if (arrival.kind !== 'message') throw new Error('refused')
  expect(arrival.message.messageId).toBe(m.messageId)
  return Effect.runPromise(
    fileArrivalProgram(arrival.message, {
      integrationId: forwarding,
      authorId: FIXTURE_ACTOR.id,
    }),
  )
}

const rowsOf = (messageId: string) =>
  db
    .select({
      id: interaction.id,
      meta: interaction.meta,
      noteId: interaction.noteId,
      sourceRef: interaction.sourceRef,
    })
    .from(interaction)
    .where(eq(interaction.messageId, messageId))

const heldOf = async (messageId: string) => {
  const rows = await rowsOf(messageId)
  expect(rows).toHaveLength(1)
  const row = rows.at(0)
  if (row === undefined) throw new Error('no row')
  return row
}

const edgesOf = async (interactionId: string) =>
  (
    await db
      .select({ id: interactionEntity.entityId })
      .from(interactionEntity)
      .where(eq(interactionEntity.interactionId, interactionId))
  )
    .map((r) => r.id)
    .sort()

const bodyVisibilityOf = async (noteId: string | null) =>
  (
    await db
      .select({ v: note.visibility })
      .from(note)
      .where(eq(note.entityId, noteId ?? ''))
  ).at(0)?.v

describe('a sent copy another lane filed first', () => {
  it('stamps the minted id on the held row', async () => {
    const m = sentCopy()
    expect((await fileForwarded(m)).kind).toBe('written')
    expect(await syncCopy(m)).toEqual({ outcome: 'duplicate' })
    const row = await heldOf(m.messageId ?? '')
    expect(row.meta).toMatchObject({ kind: 'email', sent_as: MINTED })
  })

  it('changes no meta when the duplicate carries no minted id', async () => {
    const m = sentCopy(null)
    expect((await fileForwarded(m)).kind).toBe('written')
    const before = await heldOf(m.messageId ?? '')
    expect(await syncCopy(m)).toEqual({ outcome: 'duplicate' })
    const after = await heldOf(m.messageId ?? '')
    expect(after.meta).toEqual(before.meta)
    expect(after.meta).not.toHaveProperty('sent_as')
  })

  it('leaves one row with the same minted id when the copy comes twice', async () => {
    const m = sentCopy()
    await fileForwarded(m)
    expect(await syncCopy(m)).toEqual({ outcome: 'duplicate' })
    const once = await heldOf(m.messageId ?? '')
    expect(await syncCopy(m)).toEqual({ outcome: 'duplicate' })
    const twice = await heldOf(m.messageId ?? '')
    expect(twice.meta).toEqual(once.meta)
    expect(twice.meta).toMatchObject({ sent_as: MINTED })
  })

  it('keeps a different minted id the row already holds', async () => {
    const first = sentCopy()
    expect((await syncCopy(first)).outcome).toBe('created')
    const other = { ...first, id: `m-${randomUUID().slice(0, 8)}` }
    const again = {
      ...other,
      headers: { 'X-Spaces-Message-Id': '<spaces-0c4e9a77-all@fund.example>' },
    }
    expect(await syncCopy(again)).toEqual({ outcome: 'duplicate' })
    const row = await heldOf(first.messageId ?? '')
    expect(row.meta).toMatchObject({ sent_as: MINTED })
  })

  it('ends the same whichever lane files first, but for the minted id', async () => {
    const outcomes = []
    for (const order of ['forwarded first', 'synced first'] as const) {
      const m = sentCopy()
      const messageId = m.messageId ?? ''
      if (order === 'forwarded first') {
        expect((await fileForwarded(m)).kind).toBe('written')
        const edges = await edgesOf((await heldOf(messageId)).id)
        expect(await syncCopy(m)).toEqual({ outcome: 'duplicate' })
        // The duplicate adds no edge.
        expect(await edgesOf((await heldOf(messageId)).id)).toEqual(edges)
      } else {
        expect((await syncCopy(m)).outcome).toBe('created')
        const edges = await edgesOf((await heldOf(messageId)).id)
        expect((await fileForwarded(m)).kind).toBe('duplicate')
        expect(await edgesOf((await heldOf(messageId)).id)).toEqual(edges)
      }
      const row = await heldOf(messageId)
      expect(row.meta, order).toMatchObject({ kind: 'email', sent_as: MINTED })
      // Forwarding is the consent: the body is shared either way.
      expect(await bodyVisibilityOf(row.noteId), order).toBe('shared')
      outcomes.push({ edges: await edgesOf(row.id) })
    }
    expect(outcomes.at(0)?.edges.length).toBeGreaterThan(0)
    expect(outcomes.at(0)).toEqual(outcomes.at(1))
  })
})
