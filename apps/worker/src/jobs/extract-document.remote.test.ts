import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { Effect, Exit, Layer } from 'effect'
import { eq, sql } from 'drizzle-orm'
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
 * A `remote` row keeps its text and holds no bytes. Asked to read it again,
 * the job has nothing to read, and the row must not be left `pending`.
 */
vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

const stubEnqueue = Enqueue.fromSender({ enqueue: stubSend })

beforeEach(() => {
  enqueued.length = 0
})

const run = (
  id: string,
  tag: string,
  store: Layer.Layer<ExtractionStore> = ExtractionStore.layer,
) =>
  Effect.runPromise(
    Effect.exit(
      extractDocument.run({ documentId: id }).pipe(
        Effect.provide(store),
        Effect.provideService(
          JobContext,
          JobContext.of({
            queue: QUEUES.extractDocument,
            jobId: `test-${tag}`,
            attempt: 1,
            isFinalAttempt: true,
          }),
        ),
      ),
    ),
  )

const rowOf = async (id: string) =>
  (
    await db
      .select({
        status: document.extractionStatus,
        text: document.extractedText,
      })
      .from(document)
      .where(eq(document.entityId, id))
  ).at(0)

/** Everything the job may touch, the tsvector as text. */
const snapshotOf = async (id: string) =>
  (
    await db
      .select({
        bytesState: document.bytesState,
        blobSha: document.blobSha,
        status: document.extractionStatus,
        error: document.extractionError,
        text: document.extractedText,
        tsv: sql<string | null>`${document.tsv}::text`,
        extractedAt: document.extractedAt,
      })
      .from(document)
      .where(eq(document.entityId, id))
  ).at(0)

const arrive = async (text: string) =>
  (
    await Effect.runPromise(
      intakeDocumentProgram({
        stream: Readable.from([Buffer.from(text)]),
        filename: `${text}.txt`,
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

type Status = 'pending' | 'done' | 'failed' | 'unsupported'

const settledAt = new Date('2024-03-14T09:26:53.000Z')

/** Puts a row in a state, as a revision, a retain sweep or "read again" may. */
const setState = (
  id: string,
  state: {
    bytesState: 'stored' | 'remote'
    status: Status
    text: string | null
  },
) =>
  db
    .update(document)
    .set({
      bytesState: state.bytesState,
      extractionStatus: state.status,
      extractionError:
        state.status === 'failed' || state.status === 'unsupported'
          ? 'Earlier verdict'
          : null,
      extractedText: state.text,
      tsv:
        state.text === null ? null : sql`to_tsvector('english', ${state.text})`,
      extractedAt: state.status === 'pending' ? null : settledAt,
    })
    .where(eq(document.entityId, id))

describe('a remote row asked to read its text again', () => {
  it('goes back to done with the text it has', async () => {
    const tag = randomUUID().slice(0, 8)
    const text = `Nimbus board pack ${tag}`
    const id = await arrive(text)
    await run(id, tag)
    expect(await rowOf(id)).toEqual({ status: 'done', text })

    // The bytes are dropped, then a person asks for the text to be read again.
    await db
      .update(document)
      .set({
        bytesState: 'remote',
        extractionStatus: 'pending',
        extractionError: null,
        extractedAt: null,
      })
      .where(eq(document.entityId, id))
    await run(id, tag)
    expect(await rowOf(id)).toEqual({ status: 'done', text })
  })

  it('ends failed, not pending, when it holds no text', async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(`Halcyon side letter ${tag}`)
    await setState(id, { bytesState: 'remote', status: 'pending', text: null })

    const exit = await run(id, tag)
    expect(Exit.isFailure(exit)).toBe(true)
    const after = await snapshotOf(id)
    expect(after?.status).toBe('failed')
    expect(after?.error).toMatch(/bytes are not held here/)
    expect(after?.text).toBeNull()
  })

  it('leaves a remote row that is already done exactly as it is', async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(`Juniper cap table ${tag}`)
    await setState(id, {
      bytesState: 'remote',
      status: 'done',
      text: `Juniper cap table, as read ${tag}`,
    })
    const before = await snapshotOf(id)

    await run(id, tag)
    expect(await snapshotOf(id)).toEqual(before)
    expect(before?.extractedAt).toEqual(settledAt)
  })
})

describe('a remote row a revision moves back to stored mid-job', () => {
  it("is left pending for the revision's own job", async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(`Quillon term sheet ${tag}`)
    await setState(id, {
      bytesState: 'stored',
      status: 'pending',
      text: `Quillon term sheet, as read ${tag}`,
    })
    const before = await snapshotOf(id)
    const real = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ExtractionStore
        }),
        ExtractionStore.layer,
      ),
    )
    // The job read the row while it was remote; the revision lands before
    // the settle does.
    const stale = Layer.succeed(
      ExtractionStore,
      ExtractionStore.of({
        ...real,
        read: (documentId) =>
          real
            .read(documentId)
            .pipe(
              Effect.map((row) =>
                row === null ? null : { ...row, bytesState: 'remote' as const },
              ),
            ),
      }),
    )

    await run(id, tag, stale)
    expect(await snapshotOf(id)).toEqual(before)
  })
})

describe('every bytes state, status and text', () => {
  const combos = (['stored', 'remote'] as const).flatMap((bytesState) =>
    (['pending', 'done', 'failed', 'unsupported'] as const).flatMap((status) =>
      [true, false].map((textHeld) => ({ bytesState, status, textHeld })),
    ),
  )

  it.each(combos)(
    '$bytesState, $status, text held $textHeld: never pending, and a second run changes nothing it need not',
    async ({ bytesState, status, textHeld }) => {
      const tag = randomUUID().slice(0, 8)
      const id = await arrive(`Orrery memo ${tag}`)
      await setState(id, {
        bytesState,
        status,
        text: textHeld ? `Orrery memo, as read earlier ${tag}` : null,
      })
      const before = await snapshotOf(id)

      await run(id, `${tag}-1`)
      const first = await snapshotOf(id)
      expect(first?.status).not.toBe('pending')
      if (bytesState === 'remote') expect(first?.text).toBe(before?.text)

      await run(id, `${tag}-2`)
      const second = await snapshotOf(id)
      // A stored row is read and written again; a remote one is not touched.
      if (bytesState === 'stored')
        expect({ ...second, extractedAt: null }).toEqual({
          ...first,
          extractedAt: null,
        })
      else expect(second).toEqual(first)
    },
  )
})
