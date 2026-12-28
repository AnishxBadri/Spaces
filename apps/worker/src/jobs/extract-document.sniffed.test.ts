import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { Effect, Layer } from 'effect'
import { PDFDocument } from 'pdf-lib'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { document } from '@spaces/db/schema'
import { detectFormat } from '@spaces/core/documents/extract'
import { Enqueue } from '@spaces/core/queue/enqueue'
import { QUEUES } from '@spaces/core/queue/names'
import { intakeDocumentProgram } from '@spaces/core/writes/documents/intake'
import { storage } from '@spaces/core/writes/storage'
import { enqueue as stubSend, enqueued } from '#web/test/queue-stub'
import { visionReadable } from '#web/lib/documents/vision-gate'
import { JobContext } from '../run-job'
import { ExtractionStore, extractDocument } from './extract-document'

/**
 * A file whose name and declared type say nothing is read by its bytes; the
 * format found is recorded as the row's mime in the write that stores its
 * text, so every later reader's `detectFormat(filename, mime)` agrees.
 * Real store; the queue is stubbed, as a test database has no pg-boss schema.
 */
vi.mock('#web/lib/queue', () => import('#web/test/queue-stub'))

const stubEnqueue = Enqueue.fromSender({ enqueue: stubSend })

beforeEach(() => {
  enqueued.length = 0
})

const context = (tag: string) =>
  JobContext.of({
    queue: QUEUES.extractDocument,
    jobId: `test-${tag}`,
    attempt: 1,
    isFinalAttempt: true,
  })

/**
 * A stored (uncompressed) zip, by hand: this package does not depend on a
 * zip library, and the extractor reads method 0 like any other.
 */
function storedZip(files: Record<string, string>): Buffer {
  const locals: Array<Buffer> = []
  const centrals: Array<Buffer> = []
  let offset = 0
  for (const [path, body] of Object.entries(files)) {
    const name = Buffer.from(path)
    const data = Buffer.from(body)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

const deck = (line: string): Buffer =>
  storedZip({
    '[Content_Types].xml': '<Types/>',
    'ppt/presentation.xml': '<p:presentation/>',
    'ppt/slides/slide1.xml': `<p:sld xmlns:a="x"><p:cSld><p:spTree><a:p><a:r><a:t>${line}</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>`,
  })

async function arrive(
  bytes: Buffer,
  filename: string,
  mime: string | null,
): Promise<string> {
  const { id } = await Effect.runPromise(
    intakeDocumentProgram({
      stream: Readable.from([bytes]),
      filename,
      mime,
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

const run = (id: string, tag: string, store: Layer.Layer<ExtractionStore>) =>
  Effect.runPromise(
    extractDocument
      .run({ documentId: id })
      .pipe(
        Effect.provide(store),
        Effect.provideService(JobContext, context(tag)),
        Effect.exit,
      ),
  )

const rowOf = async (id: string) => {
  const row = (
    await db.select().from(document).where(eq(document.entityId, id))
  ).at(0)
  if (!row) throw new Error(`no document row ${id}`)
  return row
}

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

describe('a file read by its bytes records the format it found', () => {
  it.each([['application/octet-stream'], [null]])(
    'an extensionless deck declared %s reads back as pptx from the row',
    async (mime) => {
      const tag = randomUUID().slice(0, 8)
      const id = await arrive(
        deck(`Nimbus raises a seed ${tag}`),
        'Nimbus investor deck',
        mime,
      )
      expect(detectFormat('Nimbus investor deck', mime)).toBeNull()
      await run(id, tag, ExtractionStore.layer)
      const row = await rowOf(id)
      expect(row.extractionStatus).toBe('done')
      expect(row.extractedText).toContain(`[Slide 1]\nNimbus raises a seed`)
      expect(detectFormat(row.filename, row.mime)).toBe('pptx')
    },
  )

  it('leaves a declared type byte-identical', async () => {
    const tag = randomUUID().slice(0, 8)
    const mime = 'text/plain; charset=utf-8'
    const id = await arrive(
      Buffer.from(`Nimbus notes ${tag}`),
      'Nimbus notes.txt',
      mime,
    )
    await run(id, tag, ExtractionStore.layer)
    const row = await rowOf(id)
    expect(row.extractionStatus).toBe('done')
    expect(row.mime).toBe(mime)
  })

  it('leaves the type of a file that ends unsupported', async () => {
    const tag = randomUUID().slice(0, 8)
    // A NUL is not text and no magic matches: nothing the bytes say either.
    const bytes = Buffer.from([0x4e, 0x69, 0x00, 0x6d, 0x62, 0x75, 0x73])
    const id = await arrive(
      bytes,
      `Nimbus blob ${tag}`,
      'application/octet-stream',
    )
    await run(id, tag, ExtractionStore.layer)
    const row = await rowOf(id)
    expect(row.extractionStatus).toBe('unsupported')
    expect(row.mime).toBe('application/octet-stream')
  })

  it('a scanned PDF with no name or type is recorded as a PDF, so vision can read it', async () => {
    const tag = randomUUID().slice(0, 8)
    const pdf = await PDFDocument.create()
    pdf.addPage()
    const id = await arrive(
      Buffer.from(await pdf.save()),
      `Nimbus signed term sheet ${tag}`,
      'application/octet-stream',
    )
    await run(id, tag, ExtractionStore.layer)
    const row = await rowOf(id)
    expect(row.extractionStatus).toBe('unsupported')
    expect(detectFormat(row.filename, row.mime)).toBe('pdf')
    expect(visionReadable(row)).toBe(true)
  })

  it('run twice leaves the identical row bar extracted_at', async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(
      deck(`Nimbus board pack ${tag}`),
      'Nimbus investor deck',
      'application/octet-stream',
    )
    await run(id, `${tag}-1`, ExtractionStore.layer)
    const { extractedAt: _first, ...first } = await rowOf(id)
    await run(id, `${tag}-2`, ExtractionStore.layer)
    const { extractedAt: _second, ...second } = await rowOf(id)
    expect(first.extractionStatus).toBe('done')
    expect(second).toEqual(first)
  })

  it('a row moved to other bytes mid-read takes neither text nor type', async () => {
    const tag = randomUUID().slice(0, 8)
    const id = await arrive(
      deck(`Nimbus first draft ${tag}`),
      'Nimbus investor deck',
      'application/octet-stream',
    )
    const real = await realStore()
    const next = deck(`Nimbus second draft ${tag}`)
    const nextSha = createHash('sha256').update(next).digest('hex')
    const racing = Layer.succeed(
      ExtractionStore,
      ExtractionStore.of({
        ...real,
        bytes: (sha) =>
          real.bytes(sha).pipe(
            Effect.tap(() =>
              Effect.promise(async () => {
                await storage().put(nextSha, next, {})
                await db
                  .update(document)
                  .set({ blobSha: nextSha, extractionStatus: 'pending' })
                  .where(eq(document.entityId, id))
              }),
            ),
          ),
      }),
    )
    await run(id, tag, racing)
    const row = await rowOf(id)
    expect(row.blobSha).toBe(nextSha)
    expect(row.extractionStatus).toBe('pending')
    expect(row.extractedText).toBeNull()
    expect(row.mime).toBe('application/octet-stream')
  })
})
