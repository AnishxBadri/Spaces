import { Effect, Schema } from 'effect'
import { nonEmpty, uuid } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { embedSourceProgram } from '#web/lib/ai/embed-source'
import type { EmbedSourceInput } from '#web/lib/ai/embed-source'
import type { EmbedSource } from '@spaces/core/writes/ai/chunk-sources'
import { causeText } from '../cause-text'
import { JobPermanent, JobRetryable } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * chunk.embed: a note's text, an embeddable attribute value or a space's
 * fingerprint → `chunk` rows, with vectors when a model is pinned. Same mapping as `document.embed`,
 * since both write through `replaceChunks`:
 * - no pin / sensitive record → completed; chunks written, no vectors
 * - the source is gone or merged → completed
 * - any other embed failure → JobPermanent with `embedMessage`'s sentence;
 *   chunks still written without vectors
 * - a slug not on the embeddable list → JobPermanent; the payload is wrong
 * - Postgres unreachable → JobRetryable; delete-and-insert in one
 *   transaction makes a retry safe
 */

const embedSourceData = Schema.Union([
  Schema.Struct({
    entityId: uuid,
    sourceKind: Schema.Literal('note'),
    sourceKey: Schema.Literal(''),
  }),
  Schema.Struct({
    entityId: uuid,
    sourceKind: Schema.Literal('attribute'),
    sourceKey: nonEmpty,
  }),
  Schema.Struct({
    entityId: uuid,
    sourceKind: Schema.Literal('space'),
    sourceKey: Schema.Literal(''),
  }),
])

export type EmbedSourceData = typeof embedSourceData.Type

const label = (s: EmbedSource) =>
  s.sourceKind === 'note'
    ? `note ${s.entityId}`
    : s.sourceKind === 'space'
      ? `space ${s.entityId}`
      : `${s.sourceKey} on ${s.entityId}`

/** The job's body, with the model seam the test uses. */
export const runEmbedSource = (
  data: EmbedSourceData,
  seam: Pick<EmbedSourceInput, 'model'> = {},
) =>
  embedSourceProgram({ ...data, ...seam }).pipe(
    Effect.tap((r) =>
      Effect.sync(() => {
        console.log(
          `[worker] chunked ${label(data)}: ${String(r.chunks)} chunk(s), ${r.embeddingModel === null ? `no vectors (${r.skipped ?? 'none'})` : `embedded with ${r.embeddingModel}`}`,
        )
      }),
    ),
    Effect.asVoid,
    Effect.catchTags({
      SensitivityEntityNotFound: () =>
        Effect.sync(() => {
          console.warn(`[worker] ${label(data)} vanished before chunking`)
        }),
      NotEmbeddable: (err) =>
        Effect.fail(
          new JobPermanent({
            reason: `${err.slug} is not an embeddable attribute of a ${err.kind}`,
          }),
        ),
      EmbedSourceFailed: (err) =>
        Effect.fail(
          new JobPermanent({
            reason: `${String(err.chunks)} chunk(s) written without vectors: ${err.reason}`,
          }),
        ),
      EmbedSourceReadFailed: (e) =>
        Effect.fail(
          new JobRetryable({
            reason: `Could not read the source: ${causeText(e.cause)}`,
          }),
        ),
      FingerprintReadFailed: (e) =>
        Effect.fail(
          new JobRetryable({
            reason: `Could not read the space: ${causeText(e.cause)}`,
          }),
        ),
      SensitivityReadFailed: (e) =>
        Effect.fail(
          new JobRetryable({
            reason: `Could not resolve sensitivity: ${causeText(e.cause)}`,
          }),
        ),
      StampWriteFailed: (e) =>
        Effect.fail(
          new JobRetryable({
            reason: `Could not write the chunks: ${causeText(e.cause)}`,
          }),
        ),
    }),
  )

export const embedSource: JobDef<EmbedSourceData> = {
  name: QUEUES.embedSource,
  schema: embedSourceData,
  refs: (data) => ({ entityId: data.entityId }),
  retry: { limit: 2, delaySeconds: 30, backoff: true },
  run: (data) => runEmbedSource(data),
}
