import { Effect } from 'effect'
import { eq, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '@spaces/db'
import { importBatch } from '@spaces/db/schema'
import { QUEUES } from '@spaces/core/queue/names'
import { completeMessage, laneTargetProgram } from '#/lib/ai/complete'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'
import { isLaneRoutedProgram } from '#/lib/ai/route'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import { WALK_CALLS_MAX } from '#/lib/ai/space-walk'
import { enqueue, jobsByKey } from '#/lib/queue'
import type { QueuedJob } from '#/lib/queue'
import { PLACE_CHAIN_NAME } from '#/lib/spaces/place-chain'
import { ImportFailed, ImportNotFound } from './stage'

/**
 * After an import, the filing chain for the companies no mapped label filed:
 * the batch report's `Place n companies`, the press, and how it went.
 * - The companies: each row's record that is a company, a deal row's
 *   company (never the deal), and every company a row's references
 *   created. Of those, the live ones.
 * - Sent: a run of the filing chain for the company whose read carries the
 *   batch. A finished one counts by the company's placement check; a
 *   failed one leaves the company to place again.
 * - The offer counts the companies in no space and not yet sent, with an
 *   estimate of the calls a press would make. Nothing runs until pressed.
 * - The press queues one `entity.place` for each, carrying the batch, which
 *   every placement it writes names in its reason. A sensitive company on
 *   a cloud route is skipped and counted, and no job is queued for it.
 * - Outside the server-fns barrel's modules: a plain export there ships to
 *   the browser.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ImportFailed({ cause }) })

/** How a batch company's placement stands, in the words the receipt filters by. */
export const PLACED_OUTCOMES = ['placed', 'no_match', 'no_material'] as const
export type PlacedOutcome = (typeof PLACED_OUTCOMES)[number]

/** The ids of the live companies the batch created or attached. */
const batchCompanyIds = (batchId: string): SQL => sql`
  select c.id from (
    select r.entity_id::text as id from import_row r
      where r.batch_id = ${batchId}::uuid and r.entity_id is not null
    union
    select e.values ->> 'company' from import_row r
      join entity e on e.id = r.entity_id
      where r.batch_id = ${batchId}::uuid and e.kind = 'deal'
    union
    select made.value from import_row r,
      jsonb_each_text(coalesce(r.plan -> 'alsoCreated', '{}'::jsonb)) made
      where r.batch_id = ${batchId}::uuid and r.entity_id is not null
  ) ids
  join entity c on c.id::text = ids.id
  where c.kind = 'company' and c.merged_into_id is null
    and c.archived_at is null`

/** The filing chain's runs for `company` that the batch's press sent. */
const batchRuns = (batchId: string, company: SQL): SQL => sql`
  select 1 from ai_run ar
  where ar.task = ${PLACE_CHAIN_NAME} and ar.entity_id = ${company}
    and ar.steps @> jsonb_build_array(jsonb_build_object('chain_step',
      jsonb_build_object('index', 0, 'outcome', 'done',
        'output', jsonb_build_object('batchId', ${batchId}::text))))`

/**
 * Whether the company `company` names (a uuid expression) is one of the
 * batch's, its batch run finished, and its placement check reads `outcome`;
 * a finished run that wrote no check had nothing it could read.
 */
export const batchOutcomeSql = (
  batchId: string,
  company: SQL,
  outcome: PlacedOutcome,
): SQL => sql`(
  ${company} in (${batchCompanyIds(batchId)})
  and exists (${batchRuns(batchId, company)} and ar.status = 'done')
  and coalesce((
    select pc.outcome::text from placement_check pc
    where pc.entity_id = ${company}
  ), 'no_material') = ${outcome}
)`

/** One company the batch created or attached. */
type BatchCompany = {
  id: string
  /** Filed in any space now. */
  filed: boolean
  /** A finished run for it carries the batch. */
  done: boolean
  /** A run for it carrying the batch is running or parked. */
  placing: boolean
  /** Its placement check's outcome, null with none. */
  outcome: PlacedOutcome | null
  /** It has something the chain reads: a description, a shared note or document. */
  reads: boolean
}

const batchCompanies = (batchId: string) =>
  query(async () => {
    const res = await db.execute<BatchCompany>(sql`
      select c.id,
        exists (
          select 1 from entity_space es where es.entity_id = c.id
        ) as filed,
        exists (${batchRuns(batchId, sql`c.id`)} and ar.status = 'done') as done,
        exists (
          ${batchRuns(batchId, sql`c.id`)}
            and ar.status in ('running', 'parked', 'waiting')
        ) as placing,
        (select pc.outcome::text from placement_check pc
          where pc.entity_id = c.id) as outcome,
        (
          coalesce(btrim(c.values ->> 'description'), '') <> ''
          or exists (
            select 1 from link l
            left join note n on n.entity_id = l.from_entity_id
            left join document d on d.entity_id = l.from_entity_id
            where l.relation = 'tagged_in' and l.to_entity_id = c.id
              and (n.visibility = 'shared' or d.visibility = 'shared')
          )
        ) as reads
      from entity c
      where c.id in (${batchCompanyIds(batchId)})
      order by c.id
    `)
    return res.rows
  })

/** What the batch report draws. */
export type ImportPlacement = {
  /** In no space and not yet sent: what a press would send. */
  left: number
  /** The model calls a press would make, estimated. */
  calls: number
  /** Sent and finished, by how the company stands now. */
  placed: number
  noMatch: number
  noMaterial: number
  /** Sent and not finished. */
  placing: number
}

/**
 * The tally, pure, so the report and the press count alike. A company with
 * something to read costs one decision, and with no embedding model one
 * more per level of the tree the walk goes down.
 */
export function importPlacementOf(
  companies: ReadonlyArray<Omit<BatchCompany, 'id'>>,
  perCompany: number,
): ImportPlacement {
  const out: ImportPlacement = {
    left: 0,
    calls: 0,
    placed: 0,
    noMatch: 0,
    noMaterial: 0,
    placing: 0,
  }
  for (const c of companies) {
    if (c.done) {
      if (c.outcome === 'placed') out.placed += 1
      else if (c.outcome === 'no_match') out.noMatch += 1
      else out.noMaterial += 1
    } else if (c.placing) out.placing += 1
    else if (!c.filed) {
      out.left += 1
      if (c.reads) out.calls += perCompany
    }
  }
  return out
}

const recordsBatch = Effect.fn('importPlace.batch')(function* (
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

/** The calls one company with something to read costs, as the chain would ask. */
const callsPerCompany = Effect.fn('importPlace.perCompany')(function* () {
  const pin = yield* readEmbeddingPinProgram().pipe(
    Effect.mapError((cause) => new ImportFailed({ cause })),
  )
  if (pin !== null) return 1
  const depth = yield* query(async () => {
    const res = await db.execute<{ depth: number }>(sql`
      select coalesce(max(nlevel(s.path)), 0)::int as depth from space s
      join entity e on e.id = s.entity_id and e.merged_into_id is null
      where not exists (
        select 1 from space arch
        where arch.path @> s.path and arch.archived_at is not null
      )
    `)
    return res.rows.at(0)?.depth ?? 0
  })
  return 1 + Math.min(depth, WALK_CALLS_MAX)
})

/**
 * The batch report's offer and counts; null when there is nothing to draw:
 * a ledger batch, or no company left to place and none sent. With no model
 * routed to `classify` nothing is offered.
 */
export const loadImportPlacementProgram = Effect.fn('loadImportPlacement')(
  function* (
    batchId: string,
    userId: string,
  ): Effect.fn.Return<ImportPlacement | null, ImportNotFound | ImportFailed> {
    const batch = yield* recordsBatch(batchId)
    if (batch.mode !== 'records') return null
    const routed = (yield* isLaneRoutedProgram('classify', userId)).normal
    const companies = yield* batchCompanies(batchId)
    const tally = importPlacementOf(
      companies,
      routed ? yield* callsPerCompany() : 0,
    )
    const offer = routed ? tally : { ...tally, left: 0, calls: 0 }
    const sent = offer.placed + offer.noMatch + offer.noMaterial + offer.placing
    return offer.left === 0 && sent === 0 ? null : offer
  },
)

/** The sentence a caller shows for counts that could not be read. */
export function importPlacementMessage(failure: unknown): string {
  if (failure instanceof ImportNotFound) return 'This import no longer exists'
  return 'Could not read the companies this import brought'
}

export type ImportPlacementPressed =
  /** `running`: companies whose own placement was already queued. */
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
 * `Place n companies`: the classify route checked at normal sensitivity,
 * then for each company in no space and not yet sent, its own sensitivity
 * against the route, and one `entity.place` job keyed on it carrying the
 * batch. pg-boss's `exclusive` policy refuses a company whose placement is
 * already queued or running; it is counted, and stays to place. Every
 * refusal comes back as a sentence.
 */
export const pressImportPlacementProgram = Effect.fn('pressImportPlacement')(
  function* (
    batchId: string,
    userId: string,
  ): Effect.fn.Return<ImportPlacementPressed> {
    const refused = (message: string): ImportPlacementPressed => ({
      status: 'refused',
      message,
    })
    return yield* Effect.gen(function* () {
      const batch = yield* recordsBatch(batchId)
      if (batch.mode !== 'records')
        return refused('A ledger import files no companies in spaces')
      yield* laneTargetProgram('classify', { sensitivity: 'normal' })
      const send = (yield* batchCompanies(batchId)).filter(
        (c) => !c.filed && !c.done && !c.placing,
      )
      if (send.length === 0)
        return refused(
          'Every company this import brought is in a space or has been placed',
        )

      const sendOne = Effect.fn('importPlace.send')(function* (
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
            QUEUES.placeEntity,
            { entityId: companyId, userId, batchId },
            { singletonKey: companyId },
          ),
        )
        if (jobId !== null) return 'queued'
        const jobs = yield* query(() =>
          jobsByKey(QUEUES.placeEntity, companyId),
        )
        return jobs !== null && jobs.some(inFlight) ? 'running' : 'down'
      })

      const sent = yield* Effect.forEach(send, (c) => sendOne(c.id), {
        concurrency: SEND_CONCURRENCY,
      })
      const count = (s: Sent) => sent.filter((x) => x === s).length
      const queued = count('queued')
      if (queued === 0 && count('down') > 0)
        return { status: 'queue-unavailable' } satisfies ImportPlacementPressed
      return {
        status: 'queued',
        queued,
        skipped: count('skipped'),
        running: count('running'),
      } satisfies ImportPlacementPressed
    }).pipe(
      Effect.catch((failure) =>
        Effect.succeed(
          refused(
            failure._tag === 'ImportNotFound'
              ? 'This import no longer exists'
              : failure._tag === 'ImportFailed'
                ? importPlacementMessage(failure)
                : completeMessage(failure),
          ),
        ),
      ),
    )
  },
)
