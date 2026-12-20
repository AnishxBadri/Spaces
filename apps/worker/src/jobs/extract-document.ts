import { createHash } from 'node:crypto'
import { Context, Effect, Layer, Schema } from 'effect'
import { eq, sql } from 'drizzle-orm'
import { uuid } from '../job-data'
import { db } from '@spaces/db'
import { document } from '@spaces/db/schema'
import { onDocumentExtracted } from '#web/lib/documents/on-extracted'
import { dropBytesAfterExtraction } from '#web/lib/documents/retain'
import {
  MailAttachments,
  mailAttachmentOf,
  mailAttachmentRefusalMessage,
} from '#web/lib/arrival/mail-attachments'
import { storage } from '@spaces/core/writes/storage'
import { linkTermMentionsInTx } from '#web/lib/glossary/link-terms'
import { extractDocumentText } from '@spaces/core/documents/extract'
import { QUEUES } from '@spaces/core/queue/names'
import { causeText } from '../cause-text'
import { JobContext, JobPermanent, JobRetryable } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * document.extract: parses a stored file's text off the web process, since
 * parsing a 200-page PDF is CPU-bound.
 *
 * Writes extracted_text and tsv together in one statement: they must never
 * disagree, or search silently returns rows whose text says otherwise.
 *
 * Failure mapping:
 * - blob unreadable → JobRetryable; only the final attempt writes 'failed',
 *   so the row reads "pending" mid-retry
 * - no stored blob → an email attachment's file from its mailbox, read in
 *   memory and never stored; anything else is JobPermanent,
 *   'unsupported'. A mailbox that cannot answer now is retried like an
 *   unreadable blob; a disconnected one is 'failed', with its reason.
 * - sha mismatch → JobPermanent, 'failed'
 * - extractor says unsupported/failed → JobPermanent, that status
 */

const extractDocumentData = Schema.Struct({
  documentId: uuid,
})

export type ExtractDocumentData = typeof extractDocumentData.Type

export interface DocumentForExtraction {
  readonly blobSha: string | null
  /** `remote`: a `retain: text` binding dropped the bytes; nothing to read. */
  readonly bytesState: 'stored' | 'remote'
  readonly filename: string | null
  readonly mime: string | null
}

/** The store read failed — Postgres or the blob backend, not the document. */
export class StoreUnavailable extends Schema.TaggedError<StoreUnavailable>()(
  'StoreUnavailable',
  { operation: Schema.String, message: Schema.String },
) {}

/** The blob is not readable right now. May well be next attempt. */
export class BlobUnreadable extends Schema.TaggedError<BlobUnreadable>()(
  'BlobUnreadable',
  { blobSha: Schema.String, message: Schema.String },
) {}

/** The document cannot be extracted, now or ever. Terminal, and explainable. */
export class ExtractionFailed extends Schema.TaggedError<ExtractionFailed>()(
  'ExtractionFailed',
  {
    status: Schema.Literals(['unsupported', 'failed']),
    reason: Schema.String,
  },
) {}

/**
 * `mailBytes` over a mailbox: the attachment's pointer, then its file. The
 * live store hands it Gmail; a test hands a stub.
 */
export const mailBytesOf = Effect.fn('extractDocument.mailBytes')(function* (
  documentId: string,
): Effect.fn.Return<
  Uint8Array | null,
  StoreUnavailable | BlobUnreadable | ExtractionFailed,
  MailAttachments
> {
  const target = yield* mailAttachmentOf(documentId).pipe(
    Effect.mapError(
      (e) =>
        new StoreUnavailable({
          operation: 'mailBytes',
          message: causeText(e.cause),
        }),
    ),
  )
  if (target._tag === 'not-remote') return null
  if (target._tag !== 'target')
    return yield* new ExtractionFailed({
      status: 'failed',
      reason: mailAttachmentRefusalMessage(target),
    })
  const mailboxes = yield* MailAttachments
  const file = yield* mailboxes
    .fetch({ connectionId: target.connectionId, pointer: target.pointer })
    .pipe(
      Effect.mapError((e) =>
        e.retryable
          ? new BlobUnreadable({
              blobSha: target.pointer.sha,
              message: e.reason,
            })
          : new ExtractionFailed({ status: 'failed', reason: e.reason }),
      ),
    )
  return new Uint8Array(file.content)
})

/**
 * The job's I/O, split out so the retryable-versus-terminal mapping can be
 * tested without Postgres or a blob store.
 */
export class ExtractionStore extends Context.Service<
  ExtractionStore,
  {
    readonly read: (
      documentId: string,
    ) => Effect.Effect<DocumentForExtraction | null, StoreUnavailable>
    readonly bytes: (
      blobSha: string,
    ) => Effect.Effect<Uint8Array, BlobUnreadable>
    /**
     * An email attachment's file, fetched once from its mailbox and held
     * only in memory; null when the row is not one.
     */
    readonly mailBytes: (
      documentId: string,
    ) => Effect.Effect<
      Uint8Array | null,
      StoreUnavailable | BlobUnreadable | ExtractionFailed
    >
    readonly markExtracted: (
      documentId: string,
      text: string,
    ) => Effect.Effect<void, StoreUnavailable>
    readonly markFailed: (
      documentId: string,
      status: 'unsupported' | 'failed',
      reason: string,
    ) => Effect.Effect<void, StoreUnavailable>
    /**
     * `document.extracted`: hands the stored text to the routed follow-on
     * lanes (`document.embed` always, `document.classify` for a document
     * still at `other`). Never fails, so it cannot fail a committed extraction.
     */
    readonly onExtracted: (documentId: string) => Effect.Effect<void>
    /**
     * The binding's retain policy, once the text is committed: under
     * `retain: text` the bytes go and the row turns `remote`
     * (`dropBytesAfterExtraction`). Never fails, as `onExtracted`.
     */
    readonly settleBytes: (documentId: string) => Effect.Effect<void>
  }
>()('spaces/worker/ExtractionStore') {
  static readonly layer = Layer.succeed(
    ExtractionStore,
    ExtractionStore.of({
      read: (documentId) =>
        Effect.tryPromise({
          try: async () =>
            (
              await db
                .select({
                  blobSha: document.blobSha,
                  bytesState: document.bytesState,
                  filename: document.filename,
                  mime: document.mime,
                })
                .from(document)
                .where(eq(document.entityId, documentId))
            ).at(0) ?? null,
          catch: (err) =>
            new StoreUnavailable({
              operation: 'read',
              message: causeText(err),
            }),
        }),
      bytes: (blobSha) =>
        Effect.tryPromise({
          try: () => storage().getBytes(blobSha),
          catch: (err) =>
            new BlobUnreadable({ blobSha, message: messageOf(err) }),
        }),
      mailBytes: (documentId) =>
        mailBytesOf(documentId).pipe(Effect.provide(MailAttachments.layer)),
      markExtracted: (documentId, text) =>
        Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const wrote = await tx
                .update(document)
                .set({
                  extractedText: text,
                  // 'english' matches the tsvector config used by the search
                  // indexes; changing it here alone would make writes and
                  // queries disagree.
                  tsv: sql`to_tsvector('english', ${text})`,
                  extractionStatus: 'done',
                  extractionError: null,
                  extractedAt: new Date(),
                })
                .where(eq(document.entityId, documentId))
                .returning({ id: document.entityId })
              // A file deleted while it was being read has no row to link
              // from: the edge would fail its foreign key and retry a job
              // with nothing left to do.
              if (wrote.length === 0) return
              // Glossary terms the text mentions become
              // `link(document → term, mentions, extracted)`, in the same
              // transaction so the text and its concept edges never
              // disagree. The sync is a diff: unchanged text writes no edge.
              await linkTermMentionsInTx(tx, {
                fromId: documentId,
                text,
                actorId: null,
              })
            }),
          catch: (err) =>
            new StoreUnavailable({
              operation: 'markExtracted',
              message: causeText(err),
            }),
        }),
      markFailed: (documentId, status, reason) =>
        Effect.tryPromise({
          try: async () => {
            await db
              .update(document)
              .set({
                extractionStatus: status,
                extractionError: reason.slice(0, 500),
                extractedAt: new Date(),
              })
              .where(eq(document.entityId, documentId))
          },
          catch: (err) =>
            new StoreUnavailable({
              operation: 'markFailed',
              message: causeText(err),
            }),
        }),
      // The one call site of `onDocumentExtracted`; a lane that runs after
      // extraction registers there, not here.
      onExtracted: (documentId) => onDocumentExtracted(documentId),
      settleBytes: (documentId) =>
        dropBytesAfterExtraction(documentId).pipe(
          Effect.tap((drop) =>
            drop._tag === 'dropped'
              ? Effect.sync(() =>
                  console.log(
                    `[worker] ${documentId}: retain text, bytes ${drop.sha.slice(0, 12)} dropped`,
                  ),
                )
              : Effect.void,
          ),
          Effect.catch((err) =>
            Effect.sync(() =>
              console.warn(
                `[worker] ${documentId}: bytes kept after extraction`,
                err,
              ),
            ),
          ),
          Effect.asVoid,
        ),
    }),
  )
}

// Whole, not `causeText`: an unreadable blob's message lands in
// `extraction_error`, which the Files tab shows, and `causeText` is for reasons
// only whoever debugs the job reads.
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The file to read: the stored blob, or an email attachment's file from its
 * mailbox, held in memory and never stored. Null when the text stands
 * and there is nothing to do.
 */
const bytesFor = Effect.fn('extractDocument.bytesFor')(function* (
  store: ExtractionStore['Service'],
  documentId: string,
  row: DocumentForExtraction,
): Effect.fn.Return<
  Uint8Array | null,
  StoreUnavailable | BlobUnreadable | ExtractionFailed
> {
  if (!row.blobSha) {
    const fetched = yield* store.mailBytes(documentId)
    if (fetched !== null) return fetched
    return yield* new ExtractionFailed({
      status: 'unsupported',
      reason: 'No stored file to extract text from',
    })
  }
  const blobSha = row.blobSha
  // Its text was derived before the bytes went; re-deriving needs them back
  // (the binding flipped to `full`), so the row's text and status stand.
  if (row.bytesState === 'remote') {
    console.warn(
      `[worker] ${documentId}: bytes not held (retain text); extraction skipped`,
    )
    return null
  }

  const bytes = yield* store.bytes(blobSha)

  // Integrity backstop: partially-compatible S3 targets (Garage) may not
  // verify on PUT. We hold the whole blob anyway, so re-verify "same sha ⇒
  // same bytes", the invariant dedupe and the immutable cache header lean on.
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== blobSha) {
    return yield* new ExtractionFailed({
      status: 'failed',
      reason: `Blob integrity check failed: stored bytes hash ${digest.slice(0, 12)}, expected ${blobSha.slice(0, 12)}. The storage backend accepted a corrupt upload.`,
    })
  }
  return bytes
})

const program = Effect.fn('extractDocument')(function* (
  data: ExtractDocumentData,
) {
  const { documentId } = data
  const store = yield* ExtractionStore
  const row = yield* store.read(documentId)

  if (!row) {
    console.warn(`[worker] document ${documentId} vanished before extraction`)
    return
  }
  const bytes = yield* bytesFor(store, documentId, row)
  if (bytes === null) return

  // Deliberately Effect.promise, not tryPromise: an extractor that throws is
  // a bug, and the wrapper's defect path is where bugs belong.
  const outcome = yield* Effect.promise(() =>
    extractDocumentText({
      bytes,
      filename: row.filename,
      mime: row.mime,
    }),
  )

  if (outcome.status !== 'done') {
    return yield* new ExtractionFailed({
      status: outcome.status,
      reason: outcome.reason,
    })
  }

  yield* store.markExtracted(documentId, outcome.text)
  // The success path's one hand-off: every follow-on lane is enqueued by
  // `onDocumentExtracted`, never from this job.
  yield* store.onExtracted(documentId)
  yield* store.settleBytes(documentId)

  console.log(
    `[worker] extracted ${outcome.text.length} chars from ${row.filename ?? documentId} (${outcome.format})`,
  )
})

/**
 * Records the terminal status on the row, then fails the job permanently.
 * The row write is what the operator reads; the JobPermanent is what stops
 * pg-boss retrying something that will never succeed.
 */
const onExtractionFailed = Effect.fn('extractDocument.onExtractionFailed')(
  function* (documentId: string, err: ExtractionFailed) {
    const store = yield* ExtractionStore
    yield* store.markFailed(documentId, err.status, err.reason)
    console.warn(`[worker] ${err.status} ${documentId}: ${err.reason}`)
    return yield* new JobPermanent({ reason: err.reason })
  },
)

/**
 * A blob we could not read is the one failure worth another attempt. The row
 * stays 'pending' while attempts remain; only the final attempt writes
 * 'failed'.
 */
const onBlobUnreadable = Effect.fn('extractDocument.onBlobUnreadable')(
  function* (documentId: string, err: BlobUnreadable) {
    const ctx = yield* JobContext
    const store = yield* ExtractionStore
    const reason = `Blob ${err.blobSha.slice(0, 12)} unreadable: ${err.message}`
    if (ctx.isFinalAttempt) {
      yield* store.markFailed(documentId, 'failed', reason)
      console.warn(`[worker] failed ${documentId}: ${reason}`)
    } else {
      console.warn(
        `[worker] ${documentId}: ${reason} — attempt ${ctx.attempt}, retrying`,
      )
    }
    return yield* new JobRetryable({ reason })
  },
)

export const extractDocument: JobDef<ExtractDocumentData, ExtractionStore> = {
  name: QUEUES.extractDocument,
  schema: extractDocumentData,
  // The document is an entity, so its id is the ledger's entity_id; the row
  // runJob writes from it is what the Files tab reads.
  refs: (data) => ({ entityId: data.documentId }),
  // Extraction is CPU-bound and synchronous once it starts, so an Effect
  // timeout could not interrupt it — pg-boss's own expiry is the backstop.
  retry: { limit: 2, delaySeconds: 30, backoff: true },
  run: (data) =>
    program(data).pipe(
      Effect.catchTag('ExtractionFailed', (err) =>
        onExtractionFailed(data.documentId, err),
      ),
      Effect.catchTag('BlobUnreadable', (err) =>
        onBlobUnreadable(data.documentId, err),
      ),
      Effect.catchTag(
        'StoreUnavailable',
        (err) =>
          new JobRetryable({
            reason: `document store unavailable during ${err.operation}: ${err.message}`,
          }),
      ),
    ),
}
