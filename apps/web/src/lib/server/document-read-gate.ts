import { Effect } from 'effect'
import { eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity } from '@spaces/db/schema'
import { canReadDocumentSql } from '@spaces/core/writes/read/can-read-sql'
import { serverQuery } from './query'

/**
 * What every document action answers for a document id it does not know.
 * An unreadable document gets the same words, so a refusal never confirms
 * that someone else's private file exists.
 */
const UNKNOWN_DOCUMENT = 'That document is gone'

/**
 * The read gate of an action handed a document id by the client: fails with
 * `refuse(UNKNOWN_DOCUMENT)` when `userId` cannot read the document, before
 * anything is read from it or enqueued against it. An id that names no
 * document passes, so the action's own missing-document answer stands.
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
  refuse: (message: string) => TRefused,
) {
  const row = (yield* serverQuery(
    () =>
      db.execute<{ readable: boolean }>(
        sql`select ${canReadDocumentSql(userId, sql`${documentId}::uuid`)} as readable`,
      ),
    'files',
  )).rows.at(0)
  if (row?.readable !== true)
    return yield* Effect.fail(refuse(UNKNOWN_DOCUMENT))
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
