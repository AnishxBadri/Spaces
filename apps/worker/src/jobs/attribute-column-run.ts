import { Effect, Schema } from 'effect'
import { nonEmpty, uuid } from '../job-data'
import { QUEUES } from '@spaces/core/queue/names'
import { columnRunProgram } from '#web/lib/ai/column-run'
import type { ColumnRunInput } from '#web/lib/ai/column-run'
import { causeText } from '../cause-text'
import { JobPermanent } from '../run-job'
import type { JobDef } from '../run-job'

/**
 * attribute.column-run: one AI attribute over one saved view, enqueued only by
 * "Run on this view" in a column header.
 * - Never retried; a refusal (inexpressible view, no AI config, unrouted lane)
 *   is permanent, and a retry would re-spend on every row not yet reached.
 * - A run the daily cap stopped completes, its `ai_run` closed `failed`; a
 *   press after the reset proposes only what is still missing.
 */

/**
 * How long one run may stay active before pg-boss expires it. A column run is
 * one lane call per row, so it gets hours, not the default 15 minutes.
 */
export const COLUMN_RUN_EXPIRE_SECONDS = 4 * 60 * 60

const attributeColumnRunData = Schema.Struct({
  viewId: uuid,
  attributeId: uuid,
  userId: nonEmpty,
})

export type AttributeColumnRunData = typeof attributeColumnRunData.Type

/** The job's body, with the seams the test uses. */
export const runAttributeColumnRun = (
  data: AttributeColumnRunData,
  seam: Pick<ColumnRunInput, 'model' | 'pageSize'> = {},
) =>
  columnRunProgram({ ...data, ...seam }).pipe(
    Effect.tap((r) =>
      Effect.sync(() => {
        console.log(
          `[worker] column run ${data.viewId}/${data.attributeId}: ${String(r.done)} row(s), ${String(r.proposed)} suggestion(s), ${String(r.failed.length)} failed${r.stopped === null ? '' : `, stopped with ${String(r.left)} left: ${r.stopped}`}`,
        )
      }),
    ),
    Effect.asVoid,
    Effect.catch(
      (failure) =>
        new JobPermanent({
          reason:
            failure._tag === 'ColumnRunRefused'
              ? failure.message
              : failure._tag === 'RunWriteFailed'
                ? `Could not record the AI run: ${causeText(failure.cause)}`
                : `Could not read the view or its records: ${causeText(failure.cause)}`,
        }),
    ),
  )

export const attributeColumnRun: JobDef<AttributeColumnRunData> = {
  name: QUEUES.attributeColumnRun,
  schema: attributeColumnRunData,
  retry: { limit: 0, delaySeconds: 0, backoff: false },
  run: (data) => runAttributeColumnRun(data),
}
