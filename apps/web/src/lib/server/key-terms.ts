import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The Files tab's Extract key terms button. Manual and pull-based, the Read
 * deck button's shape: pressing it
 * enqueues one `document.key-terms` job keyed on the document, and
 * pg-boss's `singletonKey` refuses a second press while the first is queued
 * or active. The result is a `suggestion(kind: 'note')` on the deal, never a
 * note.
 */

export const extractKeyTerms = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ documentId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { enqueueKeyTermsProgram, KeyTermsRefused } =
      await import('../ai/key-terms')
    const { requireReadableDocumentProgram, DOCUMENT_GONE } =
      await import('./document-read-gate')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(() =>
        requireReadableDocumentProgram(
          u.id,
          data.documentId,
          () => new KeyTermsRefused({ message: DOCUMENT_GONE }),
        ).pipe(Effect.andThen(enqueueKeyTermsProgram(data.documentId, u.id))),
      )()
    } catch (failure) {
      throw new Error(
        failure instanceof KeyTermsRefused
          ? failure.message
          : 'Could not start extracting the key terms',
      )
    }
  })

/** Where each document's latest key-terms read stands — polled while one runs. */
export const keyTermsStatus = createServerFn()
  .validator(
    input(
      Schema.Struct({
        documentIds: Schema.Array(uuid).check(Schema.isMaxLength(200)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { keyTermsStatusProgram } = await import('../ai/key-terms')
    const { effectFn } = await import('./effect')
    return effectFn(keyTermsStatusProgram)(data.documentIds)
  })
