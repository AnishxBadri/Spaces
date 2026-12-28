import { Effect } from 'effect'
import { eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity } from '@spaces/db/schema'
import { canReadDocumentSql } from '@spaces/core/writes/read/can-read-sql'
import { serverQuery } from './query'

/**
 * What the model-backed actions answer for a document id they do not know,
 * for their `unknown` refusal below.
 */
export const DOCUMENT_GONE = 'That document is gone'

/**
 * The read gate of an action handed a document id by the client: fails with
 * `unknown()` when `userId` cannot read the document, before anything is
 * read from it, written to it or enqueued against it. An id that names no
 * document passes, so the action's own missing-document answer stands.
 * - `unknown` must be exactly the refusal the action gives an id that names
 *   no document, so a refusal never confirms someone's private file exists.
 * - `canReadDocumentSql`, so an attachment its owner opened to the caller
 *   passes exactly as every other read of it does.
 * - Imported inside a handler only: this module holds drizzle and the
 *   server-fn modules are re-exported to the browser.
 */
export const requireReadableDocumentProgram = Effect.fn(
  'requireReadableDocumentProgram',
)(function* <TRefused>(
  userId: string,
  documentId: string,
  unknown: () => TRefused,
) {
  const row = (yield* serverQuery(
    () =>
      db.execute<{ readable: boolean }>(
        sql`select ${canReadDocumentSql(userId, sql`${documentId}::uuid`)} as readable`,
      ),
    'files',
  )).rows.at(0)
  if (row?.readable !== true) return yield* Effect.fail(unknown())
})

/**
 * Summarize's first check, made ahead of the gate: it answers a gone or
 * merged record before it looks at the document, so a caller who names a
 * gone record learns nothing about the document either way.
 */
export const requireLiveRecordProgram = Effect.fn('requireLiveRecordProgram')(
  function* <TRefused>(
    recordId: string,
    refuse: (message: string) => TRefused,
  ) {
    const record = (yield* serverQuery(
      () =>
        db
          .select({ mergedIntoId: entity.mergedIntoId })
          .from(entity)
          .where(eq(entity.id, recordId)),
      'records',
    )).at(0)
    if (!record || record.mergedIntoId !== null)
      return yield* Effect.fail(refuse('That record is gone'))
  },
)
