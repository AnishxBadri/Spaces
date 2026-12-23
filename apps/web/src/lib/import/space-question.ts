import { Effect } from 'effect'
import { eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { importBatch } from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { completeMessage, laneTargetProgram } from '#/lib/ai/complete'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import { enqueue, jobsByKey } from '#/lib/queue'
import type { QueuedJob } from '#/lib/queue'
import { ImportFailed, ImportNotFound } from './stage'

/**
 * After an import, the space question for the companies no label placed:
 * the batch report's `Suggest spaces for n companies`, and the press.
 * - The companies: each row's record that is a company, a deal row's
 *   company (never the deal), and every company a row's references
 *   created. Of those, the live ones.
 * - Asked: a finished `Suggest spaces` run for the company whose steps name
 *   the batch. A run the daily cap stopped failed, so its company is still
 *   to ask; a question answered with no proposal is asked all the same.
 * - The offer counts the companies in no space and not yet asked; the
 *   report's tally is asked out of those plus every company already asked.
 * - The press queues the record's own `Suggest spaces` job for each, with
 *   the batch in its data, so its proposals carry the import as their
 *   origin and stand under their space in Review. A sensitive company on a
 *   cloud route is skipped and counted, and no job is queued for it.
 * - Outside the server-fns barrel's modules: a plain export there ships to
 *   the browser.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ImportFailed({ cause }) })

/** One company the batch created or attached. */
type BatchCompany = {
  id: string
  name: string
  /** Filed in any space now. */
  filed: boolean
  /** A finished run for it carries the batch. */
  asked: boolean
}

const batchCompanies = (batchId: string) =>
  query(async () => {
    const res = await db.execute<BatchCompany>(sql`
      with landed as (
        select r.entity_id, r.plan from import_row r
        where r.batch_id = ${batchId}::uuid and r.entity_id is not null
      ),
      ids as (
        select l.entity_id::text as id from landed l
        union
        select e.values ->> 'company' from landed l
          join entity e on e.id = l.entity_id
          where e.kind = 'deal'
        union
        select made.value from landed l,
          jsonb_each_text(coalesce(l.plan -> 'alsoCreated', '{}'::jsonb)) made
      )
      select c.id, c.canonical_name as name,
        exists (
          select 1 from entity_space es where es.entity_id = c.id
        ) as filed,
        exists (
          select 1 from ai_run ar
          where ar.entity_id = c.id and ar.status = 'done'
            and ar.steps @> jsonb_build_array(
              jsonb_build_object('batch', ${batchId}::text))
        ) as asked
      from entity c
      join ids on ids.id = c.id::text
      where c.kind = 'company' and c.merged_into_id is null
        and c.archived_at is null
      order by c.canonical_name, c.id
    `)
    return res.rows
  })

/** What the batch report draws. */
export type ImportSpaceQuestion = {
  /** Companies in no space, and those asked whether filed since or not. */
  total: number
  asked: number
  /** In no space and not yet asked: what a press would send. */
  left: number
}

/** The tally, pure, so the report and the press count alike. */
function spaceQuestionOf(
  companies: ReadonlyArray<Pick<BatchCompany, 'filed' | 'asked'>>,
): ImportSpaceQuestion {
  let total = 0
  let asked = 0
  let left = 0
  for (const c of companies) {
    if (c.asked) asked += 1
    else if (!c.filed) left += 1
    else continue
    total += 1
  }
  return { total, asked, left }
}

const recordsBatch = Effect.fn('importSpaces.batch')(function* (
  batchId: string,
): Effect.fn.Return<
  { mode: 'records' | 'ledger' },
  ImportNotFound | ImportFailed
> {
  const batch = yield* query(() =>
    db
      .select({ mode: importBatch.mode })
      .from(importBatch)
      .where(eq(importBatch.id, batchId))
      .then((rows) => rows.at(0)),
  )
  if (!batch) return yield* new ImportNotFound()
  return batch
})

/**
 * The batch report's offer and tally; null when there is nothing to draw:
 * a ledger batch, no company in no space or asked, or no classify route.
 */
export const loadImportSpaceQuestionProgram = Effect.fn(
  'loadImportSpaceQuestion',
)(function* (
  batchId: string,
  userId: string,
): Effect.fn.Return<ImportSpaceQuestion | null, ImportNotFound | ImportFailed> {
  const batch = yield* recordsBatch(batchId)
  if (batch.mode !== 'records') return null
  const routed = yield* isLaneRoutedProgram('classify', userId)
  if (!routed.normal) return null
  const tally = spaceQuestionOf(yield* batchCompanies(batchId))
  return tally.total === 0 ? null : tally
})

/** The sentence a caller shows for a tally that could not be read. */
export function spaceQuestionMessage(failure: unknown): string {
  if (failure instanceof ImportNotFound) return 'This import no longer exists'
  return 'Could not read the companies this import brought'
}

export type ImportSpacesPressed =
  /** `running`: companies whose own `Suggest spaces` job was already queued. */
  | { status: 'queued'; queued: number; skipped: number; running: number }
  | { status: 'queue-unavailable' }
  | { status: 'refused'; message: string }

const inFlight = (j: QueuedJob): boolean =>
  j.state === 'created' || j.state === 'retry' || j.state === 'active'

/** How one company's send went. */
type Sent = 'queued' | 'skipped' | 'running' | 'down'

/** Companies a press sends at once: each is a few reads and one send. */
const SEND_CONCURRENCY = 4

/**
 * `Suggest spaces for n companies`: the classify route checked at normal
 * sensitivity, then for each company in no space and not yet asked, its
 * own sensitivity against the route, and one `entity.suggest-spaces` job
 * keyed on it carrying the batch. pg-boss's `exclusive` policy refuses a
 * company whose job is already queued or running; it is counted, and stays
 * to ask. Every refusal comes back as a sentence.
 */
export const pressImportSpacesProgram = Effect.fn('pressImportSpaces')(
  function* (
    batchId: string,
    userId: string,
  ): Effect.fn.Return<ImportSpacesPressed> {
    const refused = (message: string): ImportSpacesPressed => ({
      status: 'refused',
      message,
    })
    return yield* Effect.gen(function* () {
      const batch = yield* recordsBatch(batchId)
      if (batch.mode !== 'records')
        return refused('A ledger import files no companies in spaces')
      yield* laneTargetProgram('classify', { sensitivity: 'normal' })
      const ask = (yield* batchCompanies(batchId)).filter(
        (c) => !c.filed && !c.asked,
      )
      if (ask.length === 0)
        return refused(
          'Every company this import brought is in a space or has been asked',
        )

      const sendOne = Effect.fn('importSpaces.send')(function* (
        companyId: string,
      ): Effect.fn.Return<Sent, ImportFailed> {
        const read = yield* Effect.result(sensitivityFor(companyId))
        // A company gone since the tally is nothing to send.
        if (read._tag === 'Failure') {
          if (read.failure._tag === 'SensitivityEntityNotFound')
            return 'skipped'
          return yield* new ImportFailed({ cause: read.failure })
        }
        const sensitivity = read.success
        if (sensitivity.sensitivity === 'sensitive') {
          const routed = yield* Effect.result(
            laneTargetProgram('classify', {
              sensitivity: 'sensitive',
              via: sensitivity.via,
            }),
          )
          if (routed._tag === 'Failure') return 'skipped'
        }
        const jobId = yield* query(() =>
          enqueue(
            QUEUES.suggestSpaces,
            { entityId: companyId, userId, batchId },
            { singletonKey: companyId },
          ),
        )
        if (jobId !== null) return 'queued'
        const jobs = yield* query(() =>
          jobsByKey(QUEUES.suggestSpaces, companyId),
        )
        return jobs !== null && jobs.some(inFlight) ? 'running' : 'down'
      })

      const sent = yield* Effect.forEach(ask, (c) => sendOne(c.id), {
        concurrency: SEND_CONCURRENCY,
      })
      const count = (s: Sent) => sent.filter((x) => x === s).length
      const queued = count('queued')
      if (queued === 0 && count('down') > 0)
        return { status: 'queue-unavailable' } satisfies ImportSpacesPressed
      return {
        status: 'queued',
        queued,
        skipped: count('skipped'),
        running: count('running'),
      } satisfies ImportSpacesPressed
    }).pipe(
      Effect.catch((failure) =>
        Effect.succeed(
          refused(
            failure._tag === 'ImportNotFound'
              ? 'This import no longer exists'
              : failure._tag === 'ImportFailed'
                ? spaceQuestionMessage(failure)
                : completeMessage(failure),
          ),
        ),
      ),
    )
  },
)
