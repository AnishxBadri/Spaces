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
 * Postgres refuses a NUL in `text`. A file whose text carries one must
 * still end in a state a person can read, never `pending` for good.
 */
vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

const stubEnqueue = Enqueue.fromSender({ enqueue: stubSend })

beforeEach(() => {
  enqueued.length = 0
})

/** Files a text document whose body carries a NUL; returns its id and tag. */
async function intakeTextWithNul() {
  const tag = randomUUID().slice(0, 8)
  const { id } = await Effect.runPromise(
    intakeDocumentProgram({
      stream: Readable.from([
        Buffer.from(`Nimbus runway ${tag}\u0000 is 14 months`),
      ]),
      filename: `Nimbus export ${tag}.txt`,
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
  return { id, tag }
}

/**
 * The final attempt: the one whose failure would leave the row `pending`
 * with no retry behind it.
 */
function runFinalAttempt(id: string, tag: string) {
  return Effect.runPromise(
    extractDocument.run({ documentId: id }).pipe(
      Effect.provide(ExtractionStore.layer),
      Effect.provideService(
        JobContext,
        JobContext.of({
          queue: QUEUES.extractDocument,
          jobId: `test-${tag}`,
          attempt: 3,
          isFinalAttempt: true,
        }),
      ),
      Effect.exit,
    ),
  )
}

async function readRow(id: string) {
  return (
    await db
      .select({
        status: document.extractionStatus,
        text: document.extractedText,
      })
      .from(document)
      .where(eq(document.entityId, id))
  ).at(0)
}

describe('a text file carrying a NUL byte', () => {
  it('is stored done with its NUL dropped when the final attempt runs', async () => {
    const { id, tag } = await intakeTextWithNul()
    const exit = await runFinalAttempt(id, tag)
    const row = await readRow(id)
    expect(exit._tag).toBe('Success')
    expect(row?.status).toBe('done')
    expect(row?.text).toBe(`Nimbus runway ${tag} is 14 months`)
  })

  it('running the job a second time leaves the same text and status', async () => {
    const { id, tag } = await intakeTextWithNul()
    await runFinalAttempt(id, tag)
    const first = await readRow(id)
    const exit = await runFinalAttempt(id, tag)
    const second = await readRow(id)
    expect(exit._tag).toBe('Success')
    expect(first?.status).toBe('done')
    expect(second).toEqual(first)
  })
})
