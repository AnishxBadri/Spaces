import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { document } from '@spaces/db/schema'
import { Enqueue } from '@spaces/core/queue/enqueue'
import { QUEUES } from '@spaces/core/queue/names'
import { intakeDocumentProgram } from '@spaces/core/writes/documents/intake'
import { enqueue as stubSend, enqueued } from '#web/test/queue-stub'
import { JobContext } from '../run-job'
import { ExtractionStore, extractDocument } from './extract-document'

/**
 * Text the store refuses every time — here more distinct words than a
 * tsvector holds — is a verdict on the file once the attempts run out, never
 * a row left `pending`.
 */
vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

const stubEnqueue = Enqueue.fromSender({ enqueue: stubSend })

beforeEach(() => {
  enqueued.length = 0
})

const run = (id: string, isFinalAttempt: boolean) =>
  Effect.runPromise(
    extractDocument.run({ documentId: id }).pipe(
      Effect.provide(ExtractionStore.layer),
      Effect.provideService(
        JobContext,
        JobContext.of({
          queue: QUEUES.extractDocument,
          jobId: `test-${id}`,
          attempt: isFinalAttempt ? 3 : 1,
          isFinalAttempt,
        }),
      ),
      Effect.flip,
    ),
  )

const rowOf = async (id: string) =>
  (
    await db
      .select({
        status: document.extractionStatus,
        error: document.extractionError,
      })
      .from(document)
      .where(eq(document.entityId, id))
  ).at(0)

describe('a file whose text the store refuses', () => {
  it('stays pending while attempts remain and ends failed on the last', async () => {
    const tag = randomUUID().slice(0, 8)
    // Distinct fifteen-letter words, more than one tsvector holds.
    const words = Array.from({ length: 120_000 }, (_, i) =>
      [...i.toString(26).padStart(15, '0')]
        .map((c) => String.fromCharCode(97 + parseInt(c, 26)))
        .join(''),
    )
    const { id } = await Effect.runPromise(
      intakeDocumentProgram({
        stream: Readable.from([Buffer.from(words.join(' '))]),
        filename: `Nimbus ledger export ${tag}.txt`,
        mime: 'text/plain',
        declaredSize: null,
        kind: 'other',
        sourceClass: 'manual',
        sourceRef: null,
        provenance: {},
        fileAgainst: [],
        actor: null,
      }).pipe(Effect.provide(stubEnqueue)),
    )

    const early = await run(id, false)
    expect(early._tag).toBe('JobRetryable')
    expect((await rowOf(id))?.status).toBe('pending')

    await run(id, true)
    const row = await rowOf(id)
    expect(row?.status).toBe('failed')
    expect(row?.error).toBeTruthy()
  })
})
