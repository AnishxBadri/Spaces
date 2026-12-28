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
import {
  ExtractionStore,
  STUCK_REASON,
  extractDocument,
} from './extract-document'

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
        sha: document.blobSha,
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
    expect(row?.error).toBe(STUCK_REASON)
  })
})

const intake = async (text: string) =>
  (
    await Effect.runPromise(
      intakeDocumentProgram({
        stream: Readable.from([Buffer.from(text)]),
        filename: `Nimbus memo ${randomUUID().slice(0, 8)}.txt`,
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
  ).id

const markStuck = (id: string, sha: string | null) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* ExtractionStore
      return yield* store.markStuck(id, sha, STUCK_REASON)
    }).pipe(Effect.provide(ExtractionStore.layer)),
  )

describe('the last-attempt failure write', () => {
  it('lands on a pending row on its bytes, with or without a digest', async () => {
    for (const named of [true, false]) {
      const id = await intake(`Nimbus term sheet ${named}`)
      const sha = named ? ((await rowOf(id))?.sha ?? null) : null
      expect(await markStuck(id, sha)).toBe(true)
      expect((await rowOf(id))?.status).toBe('failed')
    }
  })

  it('never turns a finished row failed', async () => {
    const id = await intake('Nimbus side letter')
    await db
      .update(document)
      .set({ extractionStatus: 'done', extractedText: 'Nimbus side letter' })
      .where(eq(document.entityId, id))
    expect(await markStuck(id, null)).toBe(false)
    expect((await rowOf(id))?.status).toBe('done')
  })

  it('never lands on a row moved to other bytes', async () => {
    const id = await intake('Nimbus board deck')
    expect(await markStuck(id, 'e'.repeat(64))).toBe(false)
    expect((await rowOf(id))?.status).toBe('pending')
  })

  it('never fails a remote row that holds text it cannot read again', async () => {
    const id = await intake('Nimbus cap table')
    await db
      .update(document)
      .set({ bytesState: 'remote', extractedText: 'Nimbus cap table' })
      .where(eq(document.entityId, id))
    expect(await markStuck(id, (await rowOf(id))?.sha ?? null)).toBe(false)
    expect((await rowOf(id))?.status).toBe('pending')
  })
})
