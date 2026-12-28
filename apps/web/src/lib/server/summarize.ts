import { createServerFn } from '@tanstack/react-start'
import { Effect, Schema } from 'effect'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The Summarize buttons — on a Files-tab row (a document) and in a record's
 * header (the record itself). Manual and pull-based: pressing enqueues one `entity.summarize`
 * job keyed on the record and the source, and pg-boss's `singletonKey`
 * refuses a second press while the first is queued or active. The result is
 * a `suggestion(kind: 'note')` in the inbox, never a note.
 */

export const summarize = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        recordId: uuid,
        /** Null summarizes the record itself. */
        documentId: Schema.NullOr(uuid),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { enqueueSummarizeProgram, SummarizeRefused } =
      await import('../ai/summarize')
    const {
      DOCUMENT_GONE,
      requireLiveRecordProgram,
      requireReadableDocumentProgram,
    } = await import('./document-read-gate')
    const { effectFn } = await import('./effect')
    const documentId = data.documentId
    const enqueue = enqueueSummarizeProgram({
      recordId: data.recordId,
      documentId,
      userId: u.id,
    })
    const refuse = (message: string) => new SummarizeRefused({ message })
    try {
      return await effectFn(() =>
        documentId === null
          ? enqueue
          : // The program names a gone record before an unknown document;
            // the gate keeps that order, so an unreadable one reads as unknown.
            requireLiveRecordProgram(data.recordId, refuse).pipe(
              Effect.andThen(
                requireReadableDocumentProgram(u.id, documentId, () =>
                  refuse(DOCUMENT_GONE),
                ),
              ),
              Effect.andThen(enqueue),
            ),
      )()
    } catch (failure) {
      throw new Error(
        failure instanceof SummarizeRefused
          ? failure.message
          : 'Could not start the summary',
      )
    }
  })

/** Where each source's latest summary on a record stands — polled while one runs. */
export const summarizeStatus = createServerFn()
  .validator(
    input(
      Schema.Struct({
        recordId: uuid,
        sourceIds: Schema.Array(uuid).check(Schema.isMaxLength(200)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    await requireUser()
    const { summarizeStatusProgram } = await import('../ai/summarize')
    const { effectFn } = await import('./effect')
    return effectFn(summarizeStatusProgram)(data.recordId, data.sourceIds)
  })
