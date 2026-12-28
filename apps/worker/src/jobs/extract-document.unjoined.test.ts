import { randomUUID } from 'node:crypto'
import { Effect, Layer } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  accountConnection,
  document,
  integration,
  interactionDocument,
} from '@spaces/db/schema'
import { renderMessage } from '@spaces/sdk/testing'
import { QUEUES } from '@spaces/core/queue/names'
import {
  AttachmentUnavailable,
  MailAttachments,
  attachmentIn,
} from '#web/lib/arrival/mail-attachments'
import { logSyncedEmailProgram } from '#web/lib/arrival/synced'
import { minimalPdf } from '#web/test/minimal-pdf'
import { enqueued } from '#web/test/queue-stub'
import { FIXTURE_ACTOR } from '../../vitest.seed'
import { JobContext } from '../run-job'
import {
  ExtractionStore,
  extractDocument,
  mailBytesOf,
} from './extract-document'

vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

/**
 * The extract job can be handed a synced attachment before the row joining
 * it to its email is written. Until the join lands the row is not yet an
 * attachment to the job, which is a wait, never a verdict on the file.
 */

const mailbox = new Map<string, Buffer>()

const stubMailbox = Layer.succeed(
  MailAttachments,
  MailAttachments.of({
    fetch: ({ pointer }) => {
      const raw = mailbox.get(pointer.messageId)
      return raw === undefined
        ? Effect.fail(
            new AttachmentUnavailable({
              reason: 'The email is no longer in Gmail',
              retryable: false,
            }),
          )
        : attachmentIn(raw, pointer.sha)
    },
  }),
)

let gmail = ''

beforeEach(async () => {
  enqueued.length = 0
  mailbox.clear()
  const connection = (
    await db
      .insert(accountConnection)
      .values({
        userId: FIXTURE_ACTOR.id,
        provider: 'google',
        product: 'gmail',
        externalEmail: `anish+${randomUUID().slice(0, 6)}@fund.example`,
        tokensEnc: Buffer.from('never read'),
        scopes: ['openid', 'email', 'gmail.readonly'],
        createdAt: new Date(Date.now() - 3_600_000),
      })
      .returning({ id: accountConnection.id })
  ).at(0)
  if (!connection) throw new Error('no connection')
  const row = (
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
  if (!row) throw new Error('no integration')
  gmail = row.id
})

const context = (id: string, isFinalAttempt: boolean) =>
  JobContext.of({
    queue: QUEUES.extractDocument,
    jobId: `test-${id}`,
    attempt: isFinalAttempt ? 3 : 1,
    isFinalAttempt,
  })

async function syncedDeck(): Promise<{
  documentId: string
  phrase: string
  store: Layer.Layer<ExtractionStore>
}> {
  const phrase = `Nimbus flight hours ${randomUUID().slice(0, 8)}`
  const deck = minimalPdf(phrase)
  const id = `m${randomUUID().replaceAll('-', '').slice(0, 15)}`
  const raw = Buffer.from(
    renderMessage({
      id,
      labelIds: ['INBOX'],
      receivedAt: Date.now() - 60_000,
      messageId: `${randomUUID()}@nimbus.example`,
      from: 'Jo Founder <jo@nimbus.example>',
      to: ['anish@fund.example'],
      cc: [],
      subject: 'Investor deck',
      body: 'Deck attached.',
      attachments: [
        {
          filename: `Nimbus deck ${id}.pdf`,
          mime: 'application/pdf',
          content: deck.toString('latin1'),
        },
      ],
    }),
  )
  mailbox.set(id, raw)
  await Effect.runPromise(
    logSyncedEmailProgram(
      { integrationId: gmail },
      {
        providerMessageId: id,
        raw,
        receivedAt: new Date(Date.now() - 60_000),
        labels: ['Inbox'],
      },
    ),
  )
  const doc = (
    await db
      .select({ id: document.entityId })
      .from(document)
      .where(eq(document.filename, `Nimbus deck ${id}.pdf`))
  ).at(0)
  if (doc === undefined) throw new Error('no document')
  const real = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ExtractionStore
      }),
      ExtractionStore.layer,
    ),
  )
  return {
    documentId: doc.id,
    phrase,
    store: Layer.succeed(
      ExtractionStore,
      ExtractionStore.of({
        ...real,
        mailBytes: (documentId) =>
          mailBytesOf(documentId).pipe(Effect.provide(stubMailbox)),
      }),
    ),
  }
}

const statusOf = async (documentId: string) =>
  (
    await db
      .select({
        status: document.extractionStatus,
        error: document.extractionError,
        text: document.extractedText,
      })
      .from(document)
      .where(eq(document.entityId, documentId))
  ).at(0)

const run = (
  documentId: string,
  store: Layer.Layer<ExtractionStore>,
  isFinalAttempt: boolean,
) =>
  Effect.runPromise(
    extractDocument
      .run({ documentId })
      .pipe(
        Effect.provide(store),
        Effect.provideService(JobContext, context(documentId, isFinalAttempt)),
        Effect.flip,
      ),
  )

describe('a synced attachment whose job runs before its join is written', () => {
  it('is retried, stays pending, and is read once the join lands', async () => {
    const { documentId, phrase, store } = await syncedDeck()
    const joins = await db
      .delete(interactionDocument)
      .where(eq(interactionDocument.documentId, documentId))
      .returning()
    expect(joins).toHaveLength(1)

    const early = await run(documentId, store, false)
    expect(early._tag).toBe('JobRetryable')
    expect(await statusOf(documentId)).toMatchObject({
      status: 'pending',
      error: null,
    })

    await db.insert(interactionDocument).values(joins)
    await Effect.runPromise(
      extractDocument
        .run({ documentId })
        .pipe(
          Effect.provide(store),
          Effect.provideService(JobContext, context(documentId, false)),
        ),
    )
    const after = await statusOf(documentId)
    expect(after?.status).toBe('done')
    expect(after?.text).toContain(phrase)
  })

  it('ends failed, so it can be read again, when the join never lands', async () => {
    const { documentId, store } = await syncedDeck()
    await db
      .delete(interactionDocument)
      .where(eq(interactionDocument.documentId, documentId))
    const last = await run(documentId, store, true)
    expect(last._tag).toBe('JobRetryable')
    expect((await statusOf(documentId))?.status).toBe('failed')
  })
})

const rowOf = async (documentId: string) => {
  const row = (
    await db.select().from(document).where(eq(document.entityId, documentId))
  ).at(0)
  if (row === undefined) throw new Error('no document')
  // A rewrite restamps the time; every other column is the claim.
  const { extractedAt: _stamp, ...rest } = row
  return rest
}

describe('whatever the join, the attempt and the mailbox', () => {
  const cases = [true, false].flatMap((joined) =>
    [false, true].flatMap((isFinalAttempt) =>
      [true, false].map((answers) => ({ joined, isFinalAttempt, answers })),
    ),
  )

  it.each(cases)(
    'joined $joined, final $isFinalAttempt, mailbox answers $answers',
    async ({ joined, isFinalAttempt, answers }) => {
      const { documentId, store } = await syncedDeck()
      if (!joined)
        await db
          .delete(interactionDocument)
          .where(eq(interactionDocument.documentId, documentId))
      if (!answers) mailbox.clear()

      await Effect.runPromise(
        Effect.exit(
          extractDocument
            .run({ documentId })
            .pipe(
              Effect.provide(store),
              Effect.provideService(
                JobContext,
                context(documentId, isFinalAttempt),
              ),
            ),
        ),
      )
      const status = (await statusOf(documentId))?.status
      expect(status).not.toBe('unsupported')
      expect(status === 'done').toBe(joined && answers)
      expect(status === 'pending').toBe(!joined && !isFinalAttempt)
    },
  )
})

describe('a pointer read again once its join has landed', () => {
  it('leaves the identical row', async () => {
    const { documentId, store } = await syncedDeck()
    const joins = await db
      .delete(interactionDocument)
      .where(eq(interactionDocument.documentId, documentId))
      .returning()
    await run(documentId, store, false)
    await db.insert(interactionDocument).values(joins)

    const once = () =>
      Effect.runPromise(
        extractDocument
          .run({ documentId })
          .pipe(
            Effect.provide(store),
            Effect.provideService(JobContext, context(documentId, false)),
          ),
      )
    await once()
    const first = await rowOf(documentId)
    await once()
    expect(await rowOf(documentId)).toEqual(first)
    expect(first.extractionStatus).toBe('done')
  })
})
