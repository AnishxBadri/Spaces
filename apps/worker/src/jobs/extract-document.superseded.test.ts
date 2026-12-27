import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { Effect, Layer } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { document } from '@spaces/db/schema'
import { Enqueue } from '@spaces/core/queue/enqueue'
import { QUEUES } from '@spaces/core/queue/names'
import { intakeDocumentProgram } from '@spaces/core/writes/documents/intake'
import { storage } from '@spaces/core/writes/storage'
import { enqueue as stubSend, enqueued } from '#web/test/queue-stub'
import { JobContext } from '../run-job'
import { ExtractionStore, extractDocument } from './extract-document'

/**
 * A followed file can move to new bytes while the job is still reading the
 * old ones. The text a job writes must be the text of the bytes the row
 * names when it writes.
 */
vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

const stubEnqueue = Enqueue.fromSender({ enqueue: stubSend })

beforeEach(() => {
  enqueued.length = 0
})

const shaOf = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex')

const context = (tag: string) =>
  JobContext.of({
    queue: QUEUES.extractDocument,
    jobId: `test-${tag}`,
    attempt: 1,
    isFinalAttempt: true,
  })

async function realStore() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ExtractionStore
      }),
      ExtractionStore.layer,
    ),
  )
}

async function arrive(tag: string, text: string): Promise<string> {
  const { id } = await Effect.runPromise(
    intakeDocumentProgram({
      stream: Readable.from([Buffer.from(text)]),
      filename: `Nimbus notes ${tag}.txt`,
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
  return id
}

/** The row moved to `next` as a revision does: new bytes stored, back to pending. */
async function advance(id: string, next: Buffer): Promise<string> {
  const sha = shaOf(next)
  await storage().put(sha, next, {})
  await db
    .update(document)
    .set({ blobSha: sha, extractionStatus: 'pending', extractionError: null })
    .where(eq(document.entityId, id))
  return sha
}

const rowOf = async (id: string) =>
  (
    await db
      .select({
        blobSha: document.blobSha,
        status: document.extractionStatus,
        text: document.extractedText,
        error: document.extractionError,
      })
      .from(document)
      .where(eq(document.entityId, id))
  ).at(0)

describe('a row that moved to new bytes while the old ones were being read', () => {
  it('does not take the old bytes’ text', async () => {
    const tag = randomUUID().slice(0, 8)
    const oldText = `Nimbus first draft ${tag}`
    const newText = `Nimbus second draft ${tag}`
    const id = await arrive(tag, oldText)
    const real = await realStore()
    let newSha = ''
    const racing = Layer.succeed(
      ExtractionStore,
      ExtractionStore.of({
        ...real,
        // The old bytes are in hand; the row advances before the write.
        bytes: (sha) =>
          real.bytes(sha).pipe(
            Effect.tap(() =>
              Effect.promise(async () => {
                newSha = await advance(id, Buffer.from(newText))
              }),
            ),
          ),
      }),
    )
    enqueued.length = 0
    await Effect.runPromise(
      extractDocument
        .run({ documentId: id })
        .pipe(
          Effect.provide(racing),
          Effect.provideService(JobContext, context(tag)),
        ),
    )
    const mid = await rowOf(id)
    expect(mid?.blobSha).toBe(newSha)
    expect(mid?.text ?? '').not.toContain('first draft')
    expect(mid?.status).toBe('pending')
    // Nothing downstream is told about text that was never written.
    expect(enqueued.map((e) => e.name)).not.toContain(QUEUES.embedDocument)

    // The revision's own job then reads the new bytes.
    await Effect.runPromise(
      extractDocument
        .run({ documentId: id })
        .pipe(
          Effect.provide(ExtractionStore.layer),
          Effect.provideService(JobContext, context(tag)),
        ),
    )
    const after = await rowOf(id)
    expect(after?.status).toBe('done')
    expect(after?.text).toBe(newText)
  })

  it('does not take the old bytes’ failure', async () => {
    const tag = randomUUID().slice(0, 8)
    const newText = `Nimbus readable draft ${tag}`
    // Whitespace only: the extractor answers `unsupported` for these bytes.
    const id = await arrive(tag, `   \n \n  ${' '.repeat(tag.length)}`)
    const real = await realStore()
    const racing = Layer.succeed(
      ExtractionStore,
      ExtractionStore.of({
        ...real,
        bytes: (sha) =>
          real
            .bytes(sha)
            .pipe(
              Effect.tap(() =>
                Effect.promise(() => advance(id, Buffer.from(newText))),
              ),
            ),
      }),
    )
    await Effect.runPromise(
      extractDocument
        .run({ documentId: id })
        .pipe(
          Effect.provide(racing),
          Effect.provideService(JobContext, context(tag)),
          Effect.exit,
        ),
    )
    const mid = await rowOf(id)
    expect(mid?.status).toBe('pending')
    expect(mid?.error).toBeNull()
  })
})

type Step = 'a-reads' | 'advances' | 'a-writes' | 'b-runs'
const STEPS: ReadonlyArray<Step> = ['a-reads', 'advances', 'a-writes', 'b-runs']

function permutations<T>(items: ReadonlyArray<T>): Array<Array<T>> {
  if (items.length <= 1) return [[...items]]
  return items.flatMap((head, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      head,
      ...rest,
    ]),
  )
}

// A job reads before it writes; the revision's job exists only once the row
// has moved.
const CAUSAL = permutations(STEPS).filter(
  (order) =>
    order.indexOf('a-reads') < order.indexOf('a-writes') &&
    order.indexOf('advances') < order.indexOf('b-runs'),
)

const runJob = (id: string, tag: string, store: Layer.Layer<ExtractionStore>) =>
  extractDocument
    .run({ documentId: id })
    .pipe(
      Effect.provide(store),
      Effect.provideService(JobContext, context(tag)),
      Effect.exit,
    )

describe('every causal ordering of a revision against the old bytes’ job', () => {
  it('enumerates the six orderings', () => {
    expect(CAUSAL).toHaveLength(6)
  })

  it.each(CAUSAL.map((order) => [order.join(' → '), order] as const))(
    '%s: a done row holds the text of the bytes it names, and the revision’s job is idempotent',
    async (_name, order) => {
      const tag = randomUUID().slice(0, 8)
      const textA = `Nimbus memo version one ${tag}`
      const textB = `Nimbus memo version two ${tag}`
      const id = await arrive(tag, textA)
      const textOf = new Map([
        [shaOf(Buffer.from(textA)), textA],
        [shaOf(Buffer.from(textB)), textB],
      ])
      const real = await realStore()
      const plain = Layer.succeed(ExtractionStore, real)

      const step = (s: Step): Effect.Effect<void> =>
        s === 'advances'
          ? Effect.promise(() => advance(id, Buffer.from(textB)))
          : s === 'b-runs'
            ? runJob(id, `${tag}-b`, plain).pipe(Effect.asVoid)
            : Effect.void
      const steps = (list: ReadonlyArray<Step>) =>
        Effect.forEach(list, step, { discard: true })

      const readAt = order.indexOf('a-reads')
      const writeAt = order.indexOf('a-writes')
      const before = order.slice(0, readAt)
      const between = order.slice(readAt + 1, writeAt)
      const after = order.slice(writeAt + 1)

      // Job A's read ends when its bytes are in hand; whatever falls between
      // its read and its write happens right then.
      const jobA = Layer.succeed(
        ExtractionStore,
        ExtractionStore.of({
          ...real,
          bytes: (sha) =>
            real.bytes(sha).pipe(Effect.tap(() => steps(between))),
        }),
      )

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* steps(before)
          yield* runJob(id, `${tag}-a`, jobA)
          yield* steps(after)
        }),
      )

      const end = await rowOf(id)
      expect(end?.blobSha).toBe(shaOf(Buffer.from(textB)))
      if (end?.status === 'done')
        expect(end.text).toBe(textOf.get(end.blobSha ?? ''))
      // Every ordering ends with the revision read, whichever job read it.
      expect(end?.status).toBe('done')
      expect(end?.text).toBe(textB)

      await Effect.runPromise(runJob(id, `${tag}-b2`, plain))
      const again = await rowOf(id)
      expect({ text: again?.text, status: again?.status }).toEqual({
        text: end?.text,
        status: end?.status,
      })
    },
  )
})

describe('a stored document with no revision', () => {
  it('extracted twice in a row leaves the identical row', async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(tag, `Nimbus board pack ${tag}`)
    const plain = Layer.succeed(ExtractionStore, await realStore())
    await Effect.runPromise(runJob(id, `${tag}-1`, plain))
    const first = await rowOf(id)
    await Effect.runPromise(runJob(id, `${tag}-2`, plain))
    const second = await rowOf(id)
    expect(first?.status).toBe('done')
    expect(first?.text).toBe(`Nimbus board pack ${tag}`)
    expect(second).toEqual(first)
  })
})
