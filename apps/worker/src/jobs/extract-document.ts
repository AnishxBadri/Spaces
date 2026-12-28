import { createHash } from 'node:crypto'
import { Context, Effect, Layer, Schema } from 'effect'
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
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
import { attachmentPointerOf } from '#web/lib/arrival/attachment-pointer'
import { storage } from '@spaces/core/writes/storage'
import { linkTermMentionsInTx } from '#web/lib/glossary/link-terms'
import {
  canonicalMime,
  detectFormat,
  extractDocumentText,
} from '@spaces/core/documents/extract'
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
 *   memory and never stored. A mailbox that cannot answer now is retried
 *   like an unreadable blob; a disconnected one is 'failed', with its
 *   reason. A mailbox pointer not yet joined to its email is retried the
 *   same way, never 'unsupported'; any other blobless row is JobPermanent,
 *   'unsupported'.
 * - sha mismatch → JobPermanent, 'failed'
 * - extractor says unsupported/failed → JobPermanent, that status
 * - bytes dropped by `retain: text` → nothing to read: a pending row that
 *   holds text goes back to 'done' as it stands, one without text ends
 *   'failed' (JobPermanent); either only while the row is still remote on
 *   the same bytes, as a revision's own job owns a row moved off them
 * - store unavailable → JobRetryable; the final attempt tries once to write
 *   'failed' (`markStuck`), so text the store refuses every time never
 *   leaves the row 'pending'. It lands only on a row still pending on the
 *   same bytes, and a store too far gone to take it still ends JobRetryable.
 *   A remote row holding text is the exception: 'failed' would hide text it
 *   cannot read again, so it waits pending for "read again"
 * - a terminal write names the digest of the bytes it read and lands only
 *   while the row still names them (or names none); a row moved to other
 *   bytes, or gone, ends the job quietly, as the revision's job owns it
 */

const extractDocumentData = Schema.Struct({
  documentId: uuid,
})

export type ExtractDocumentData = typeof extractDocumentData.Type

export interface DocumentForExtraction {
  readonly blobSha: string | null
  /** `remote`: a `retain: text` binding dropped the bytes; nothing to read. */
  readonly bytesState: 'stored' | 'remote'
  /** Whether the row holds extracted text; the text itself is not read. */
  readonly textHeld: boolean
  readonly filename: string | null
  readonly mime: string | null
  /** With `connectionId`, marks a synced attachment's mailbox pointer. */
  readonly externalId: string | null
  readonly connectionId: string | null
}

/** The store read failed — Postgres or the blob backend, not the document. */
export class StoreUnavailable extends Schema.TaggedError<StoreUnavailable>()(
  'StoreUnavailable',
  {
    operation: Schema.String,
    message: Schema.String,
    /**
     * The digest of the bytes the operation was about, so a final-attempt
     * 'failed' lands only on a row still naming them; null before any were read.
     */
    sha: Schema.NullOr(Schema.String),
  },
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
    /** The bytes the verdict is about; null when it is about the row itself. */
    sha: Schema.NullOr(Schema.String),
    /** A type found in the bytes, recorded with the verdict; absent leaves the row's. */
    mime: Schema.optionalKey(Schema.String),
  },
) {}

/** What a pending row whose bytes are not held settles to. */
export type UnreadVerdict =
  | { readonly status: 'done' }
  | { readonly status: 'failed'; readonly reason: string }

/** Bytes in hand, with the sha256 that names them. */
export interface ReadBytes {
  readonly bytes: Uint8Array
  readonly sha: string
}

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
          sha: null,
        }),
    ),
  )
  if (target._tag === 'not-remote') return null
  if (target._tag !== 'target')
    return yield* new ExtractionFailed({
      status: 'failed',
      reason: mailAttachmentRefusalMessage(target),
      sha: null,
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
          : new ExtractionFailed({
              status: 'failed',
              reason: e.reason,
              sha: null,
            }),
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
    /**
     * Lands only while the row names `sha` or no bytes at all; true when a
     * row took it. A non-null `mime` is recorded in the same write, so the
     * row never holds the text without the type it was read as; null leaves
     * the column alone.
     */
    readonly markExtracted: (
      documentId: string,
      sha: string,
      text: string,
      mime: string | null,
    ) => Effect.Effect<boolean, StoreUnavailable>
    /**
     * As `markExtracted`, `mime` included; a null `sha` is a verdict about
     * the row, not about bytes read, and lands whatever the row names.
     */
    readonly markFailed: (
      documentId: string,
      sha: string | null,
      status: 'unsupported' | 'failed',
      reason: string,
      mime: string | null,
    ) => Effect.Effect<boolean, StoreUnavailable>
    /**
     * The final attempt's last word after the store refused a write: 'failed'
     * with `reason`, landing only on a row still 'pending', still naming
     * `sha` when one is given, and not a `remote` row that holds text (whose
     * bytes are gone, so its text could not be read again). True when a row
     * took it.
     */
    readonly markStuck: (
      documentId: string,
      sha: string | null,
      reason: string,
    ) => Effect.Effect<boolean, StoreUnavailable>
    /**
     * Settles a pending `remote` row without reading anything: lands only
     * while the row is still remote, names `sha`, is pending, and holds text
     * exactly when the verdict is 'done'; true when a row took it.
     */
    readonly settleUnread: (
      documentId: string,
      sha: string,
      verdict: UnreadVerdict,
    ) => Effect.Effect<boolean, StoreUnavailable>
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
                  textHeld: sql<boolean>`${document.extractedText} is not null`,
                  filename: document.filename,
                  mime: document.mime,
                  externalId: document.externalId,
                  connectionId: document.connectionId,
                })
                .from(document)
                .where(eq(document.entityId, documentId))
            ).at(0) ?? null,
          catch: (err) =>
            new StoreUnavailable({
              operation: 'read',
              message: causeText(err),
              sha: null,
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
      markExtracted: (documentId, sha, text, mime) =>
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
                  ...(mime === null ? {} : { mime }),
                })
                .where(stillNames(documentId, sha))
                .returning({ id: document.entityId })
              // A file deleted while it was being read has no row to link
              // from (the edge would fail its foreign key); one moved to
              // other bytes must not take this text. Either way, no edge.
              if (wrote.length === 0) return false
              // Glossary terms the text mentions become
              // `link(document → term, mentions, extracted)`, in the same
              // transaction so the text and its concept edges never
              // disagree. The sync is a diff: unchanged text writes no edge.
              await linkTermMentionsInTx(tx, {
                fromId: documentId,
                text,
                actorId: null,
              })
              return true
            }),
          catch: (err) =>
            new StoreUnavailable({
              operation: 'markExtracted',
              message: causeText(err),
              sha,
            }),
        }),
      markFailed: (documentId, sha, status, reason, mime) =>
        Effect.tryPromise({
          try: async () => {
            const wrote = await db
              .update(document)
              .set({
                extractionStatus: status,
                extractionError: reason.slice(0, 500),
                extractedAt: new Date(),
                ...(mime === null ? {} : { mime }),
              })
              .where(
                sha === null
                  ? eq(document.entityId, documentId)
                  : stillNames(documentId, sha),
              )
              .returning({ id: document.entityId })
            return wrote.length > 0
          },
          catch: (err) =>
            new StoreUnavailable({
              operation: 'markFailed',
              message: causeText(err),
              sha,
            }),
        }),
      markStuck: (documentId, sha, reason) =>
        Effect.tryPromise({
          try: async () => {
            const wrote = await db
              .update(document)
              .set({
                extractionStatus: 'failed',
                extractionError: reason.slice(0, 500),
                extractedAt: new Date(),
              })
              .where(
                and(
                  sha === null
                    ? eq(document.entityId, documentId)
                    : stillNames(documentId, sha),
                  eq(document.extractionStatus, 'pending'),
                  or(
                    eq(document.bytesState, 'stored'),
                    isNull(document.extractedText),
                  ),
                ),
              )
              .returning({ id: document.entityId })
            return wrote.length > 0
          },
          catch: (err) =>
            new StoreUnavailable({
              operation: 'markStuck',
              message: causeText(err),
              sha,
            }),
        }),
      settleUnread: (documentId, sha, verdict) =>
        Effect.tryPromise({
          try: async () => {
            const wrote = await db
              .update(document)
              .set({
                extractionStatus: verdict.status,
                extractionError:
                  verdict.status === 'done'
                    ? null
                    : verdict.reason.slice(0, 500),
                extractedAt: new Date(),
              })
              .where(
                and(
                  eq(document.entityId, documentId),
                  eq(document.bytesState, 'remote'),
                  eq(document.blobSha, sha),
                  eq(document.extractionStatus, 'pending'),
                  verdict.status === 'done'
                    ? isNotNull(document.extractedText)
                    : isNull(document.extractedText),
                ),
              )
              .returning({ id: document.entityId })
            return wrote.length > 0
          },
          catch: (err) =>
            new StoreUnavailable({
              operation: 'settleUnread',
              message: causeText(err),
              sha,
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

// Null matches: a mailbox attachment holds no blob, and "Keep a copy" may store
// the very bytes being read, under the same digest, mid-job.
function stillNames(documentId: string, sha: string) {
  return and(
    eq(document.entityId, documentId),
    or(isNull(document.blobSha), eq(document.blobSha, sha)),
  )
}

const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

// Whole, not `causeText`: an unreadable blob's message lands in
// `extraction_error`, which the Files tab shows, and `causeText` is for reasons
// only whoever debugs the job reads.
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The file to read: the stored blob, or an email attachment's file from its
 * mailbox, held in memory and never stored.
 */
const bytesFor = Effect.fn('extractDocument.bytesFor')(function* (
  store: ExtractionStore['Service'],
  documentId: string,
  row: DocumentForExtraction,
): Effect.fn.Return<
  ReadBytes,
  StoreUnavailable | BlobUnreadable | ExtractionFailed
> {
  if (!row.blobSha) {
    const fetched = yield* store.mailBytes(documentId)
    if (fetched !== null) return { bytes: fetched, sha: sha256(fetched) }
    // The mailbox recognises an attachment only through its email's join,
    // which may commit after this job starts or fail until a re-delivery
    // rejoins it: a wait, so the final attempt leaves 'failed', which
    // "extract again" re-reads, never 'unsupported'.
    const pointer =
      row.connectionId === null ? null : attachmentPointerOf(row.externalId)
    if (pointer !== null)
      return yield* new BlobUnreadable({
        blobSha: pointer.sha,
        message: 'The email this attachment belongs to is not joined to it yet',
      })
    return yield* new ExtractionFailed({
      status: 'unsupported',
      reason: 'No stored file to extract text from',
      sha: null,
    })
  }
  const blobSha = row.blobSha
  const bytes = yield* store.bytes(blobSha)

  // Integrity backstop: partially-compatible S3 targets (Garage) may not
  // verify on PUT. We hold the whole blob anyway, so re-verify "same sha ⇒
  // same bytes", the invariant dedupe and the immutable cache header lean on.
  const digest = sha256(bytes)
  if (digest !== blobSha) {
    return yield* new ExtractionFailed({
      status: 'failed',
      reason: `Blob integrity check failed: stored bytes hash ${digest.slice(0, 12)}, expected ${blobSha.slice(0, 12)}. The storage backend accepted a corrupt upload.`,
      sha: blobSha,
    })
  }
  return { bytes, sha: blobSha }
})

const superseded = (documentId: string, sha: string | null) =>
  Effect.sync(() =>
    console.warn(
      `[worker] ${documentId}: moved off bytes ${(sha ?? '').slice(0, 12)} or gone mid-read; its result is dropped`,
    ),
  )

/**
 * A `remote` row has nothing to read: its text was derived before the bytes
 * went, and re-deriving needs them back (the binding flipped to `full`). A
 * pending one is settled from what it holds, so "read again" never strands it.
 */
const settleUnread = Effect.fn('extractDocument.settleUnread')(function* (
  store: ExtractionStore['Service'],
  documentId: string,
  row: DocumentForExtraction,
  sha: string,
) {
  const verdict: UnreadVerdict = row.textHeld
    ? { status: 'done' }
    : {
        status: 'failed',
        reason:
          "This file's bytes are not held here, so there is nothing to read its text from",
      }
  const wrote = yield* store.settleUnread(documentId, sha, verdict)
  console.warn(
    `[worker] ${documentId}: bytes not held (retain text); nothing read${wrote ? `, row ${verdict.status}` : ''}`,
  )
  if (wrote && verdict.status === 'failed')
    return yield* new JobPermanent({ reason: verdict.reason })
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
  if (row.blobSha !== null && row.bytesState === 'remote')
    return yield* settleUnread(store, documentId, row, row.blobSha)
  const read = yield* bytesFor(store, documentId, row)

  // Deliberately Effect.promise, not tryPromise: an extractor that throws is
  // a bug, and the wrapper's defect path is where bugs belong.
  const outcome = yield* Effect.promise(() =>
    extractDocumentText({
      bytes: read.bytes,
      filename: row.filename,
      mime: row.mime,
    }),
  )

  // A format found in the bytes is recorded as the row's type, whatever the
  // verdict, so every reader's `detectFormat(filename, mime)` agrees with this
  // read (a scanned PDF is offered vision by it); a declared one is the
  // provider's own statement and is never rewritten.
  if (outcome.status !== 'done') {
    const found =
      outcome.format !== 'unknown' &&
      detectFormat(row.filename, row.mime) === null
        ? canonicalMime(outcome.format)
        : null
    return yield* new ExtractionFailed({
      status: outcome.status,
      reason: outcome.reason,
      sha: read.sha,
      ...(found === null ? {} : { mime: found }),
    })
  }
  const recordMime = outcome.sniffed ? canonicalMime(outcome.format) : null
  if (
    !(yield* store.markExtracted(
      documentId,
      read.sha,
      outcome.text,
      recordMime,
    ))
  )
    return yield* superseded(documentId, read.sha)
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
    if (
      !(yield* store.markFailed(
        documentId,
        err.sha,
        err.status,
        err.reason,
        err.mime ?? null,
      ))
    )
      return yield* superseded(documentId, err.sha)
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
      if (
        !(yield* store.markFailed(
          documentId,
          err.blobSha,
          'failed',
          reason,
          null,
        ))
      )
        return yield* superseded(documentId, err.blobSha)
      console.warn(`[worker] failed ${documentId}: ${reason}`)
    } else {
      console.warn(
        `[worker] ${documentId}: ${reason} — attempt ${ctx.attempt}, retrying`,
      )
    }
    return yield* new JobRetryable({ reason })
  },
)

/** What a row the store would not settle shows; "extract again" retries it. */
export const STUCK_REASON =
  'Its text could not be saved after several attempts. Extract it again to retry.'

/**
 * A store failure is retried, but the final attempt tries once to write
 * 'failed': a store that refuses this row's own text every time would
 * otherwise leave it 'pending' for good. The store's message stays in the
 * job's reason; the row gets a plain one, as `extraction_error` is shown in
 * the app. A store that cannot take even that write ends JobRetryable all
 * the same.
 */
const onStoreUnavailable = Effect.fn('extractDocument.onStoreUnavailable')(
  function* (documentId: string, err: StoreUnavailable) {
    const ctx = yield* JobContext
    const retry = new JobRetryable({
      reason: `document store unavailable during ${err.operation}: ${err.message}`,
    })
    if (!ctx.isFinalAttempt) return yield* retry
    const store = yield* ExtractionStore
    const wrote = yield* store
      .markStuck(documentId, err.sha, STUCK_REASON)
      .pipe(
        Effect.catchTag('StoreUnavailable', (again) =>
          Effect.sync(() => {
            console.warn(
              `[worker] ${documentId}: left pending, the store took no failure either: ${again.message}`,
            )
            return false
          }),
        ),
      )
    if (wrote)
      console.warn(
        `[worker] failed ${documentId}: store refused ${err.operation} on the last attempt: ${err.message}`,
      )
    return yield* retry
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
      // Last: a store failure inside either handler above lands here too.
      Effect.catchTag('StoreUnavailable', (err) =>
        onStoreUnavailable(data.documentId, err),
      ),
    ),
}
