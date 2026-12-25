import { Effect } from 'effect'
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  like,
  or,
  sql,
} from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  attributeEvent,
  entity,
  importBatch,
  importRow,
  jobRun,
  objectDef,
} from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import {
  coreKindOf,
  IDENTITY_KEY_ATTRIBUTES,
} from '@spaces/core/attributes/registry'
import { fitMapping } from '@spaces/core/import/mapping'
import {
  commitOutcomeOf,
  createKeysOf,
  emptyRun,
  foldMerged,
  runLinePrefix,
  SKIP_BOTH_REASON,
} from '@spaces/core/import/commit'
import { QUEUES } from '@spaces/core/queue/names'
import { enqueue, jobsByKey } from '#/lib/queue'
import { resolveEntityInTx } from '@spaces/core/writes/entities/resolve'
import {
  canonicalId,
  sweepNameSimilarity,
} from '@spaces/core/writes/entities/sweep'
import {
  AttributeValidationError,
  EntityNotFound,
  setValuesInTx,
} from '@spaces/core/writes/attributes/values'
import {
  ObjectRejected,
  createRecordInTxProgram,
  sweepRecordName,
} from '@spaces/core/writes/attributes/object-registry'
import { enqueueSourceEmbed } from '#/lib/ai/enqueue-embed'
import { birthDealProgram } from '#/lib/deals/birth'
import { emitDomainEvent } from '#/lib/events/emit'
import { recordPath } from '#/lib/record-path'
import { tagByHand } from '#/lib/spaces/tag'
import { liveImportSpaces, loadReceiptSpaces } from './filings'
import { mappingObjectOf } from './mapping'
import { commitLedgerProgram, loadLedgerReceiptProgram } from './ledger-commit'
import { ImportFailed, ImportNotFound, ImportRefused } from './stage'
import type { LedgerReceipt } from './ledger-commit'
import type { Tx } from '@spaces/core/writes/attributes/values'
import type { EmbedSource } from '@spaces/core/writes/ai/chunk-sources'
import type {
  CoreIdentityKey,
  ObjectKind,
} from '@spaces/core/attributes/registry'
import type {
  CommitCounts,
  CommitOutcome,
  CommitRun,
} from '@spaces/core/import/commit'
import type { ImportAlsoCreate, RowPlan } from '@spaces/core/import/plan'
import type {
  Mapping,
  MappingAttribute,
  RelatedRegistry,
} from '@spaces/core/import/mapping'
import type { ImportReference } from '@spaces/core/import/references'
import type { ImportBatchStatus, ImportVerdict } from '@spaces/db/schema'
import type { JobRunStatus } from '@spaces/db/schema/jobs'
import type { ImportFailure } from './stage'
import type { ReceiptSpace } from './filings'
import type { ImportFiling } from '@spaces/db/schema/import'
import type { MappingObject } from './mapping'

/**
 * Idempotent commit: the `import.commit` job replays the stored plan row by
 * row, each row in its own transaction — secondary creates, then the record
 * through the creator the plan named, then references, then values through
 * `setValues` (source `import`, the importing human as actor, the batch id on
 * every `attribute_event`).
 * - Per-row errors, never all-or-nothing: a failure rolls back that row alone
 *   and leaves its reason on `import_row.error`; the next row carries on.
 * - Re-run writes nothing: a row holding an `entity_id` is passed over, so a
 *   failed row can be re-run alone (`onlyFailed`).
 * - The plan is intent; the creators are truth. Each row is resolved again in
 *   its transaction, and a differing answer is kept beside the verdict
 *   (`committedAs`).
 * - An import is a human write: it writes values directly and never proposes.
 *   Near-identical names reach review through the creators' own sweeps, run
 *   after the row commits.
 * - A row's spaces file its record — a deal row's company, never the deal —
 *   by hand through `tagByHand`, in the row's transaction; a filing already
 *   there writes nothing, and the receipt names only the filings this
 *   commit inserted. Its `filed` starts no auto-enrich.
 * - A ledger batch shares the request, job, refusals and receipt; its rows go
 *   through `commitLedgerProgram` as portfolio events, not records.
 * - Outside the server-fns barrel's modules: a plain export there ships to
 *   the browser.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ImportFailed({ cause }) })

/** The sentence a caller shows for a commit refusal. */
export function commitMessage(failure: unknown): string {
  if (failure instanceof ImportRefused) return failure.reason
  if (failure instanceof ImportNotFound) return 'This import no longer exists'
  return 'Could not commit this import'
}

// ---------------------------------------------------------------------------
// Requesting a commit
// ---------------------------------------------------------------------------

export type CommitRequest = {
  batchId: string
  /** The human committing — the actor of every value the job writes. */
  userId: string
  /** Re-run only the rows whose last attempt failed. */
  onlyFailed: boolean
}

/** Rows still waiting on a collision decision. */
const undecidedOf = (batchId: string) =>
  query(() =>
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(importRow)
      .where(
        and(eq(importRow.batchId, batchId), eq(importRow.verdict, 'collide')),
      )
      .then((r) => r.at(0)?.n ?? 0),
  )

const failedOf = (batchId: string) =>
  query(() =>
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(importRow)
      .where(and(eq(importRow.batchId, batchId), isNotNull(importRow.error)))
      .then((r) => r.at(0)?.n ?? 0),
  )

/** What a batch must be before a commit may run, said as a refusal. */
const committableBatch = Effect.fn('committableBatch')(function* (
  batchId: string,
  onlyFailed: boolean,
) {
  const batch = yield* query(() =>
    db
      .select()
      .from(importBatch)
      .where(eq(importBatch.id, batchId))
      .then((rows) => rows.at(0)),
  )
  if (!batch) return yield* new ImportNotFound()
  if (batch.mode === 'records' && batch.targetObjectId === null)
    return yield* new ImportRefused({
      reason: 'Pick the object this import fills before committing it',
    })
  if (batch.status === 'staged')
    return yield* new ImportRefused({
      reason: 'Preview the import before committing it',
    })
  const undecided = yield* undecidedOf(batchId)
  if (undecided > 0)
    return yield* new ImportRefused({
      reason: `${undecided} rows collide — decide them before committing`,
    })
  if (onlyFailed && (yield* failedOf(batchId)) === 0)
    return yield* new ImportRefused({ reason: 'No failed rows to retry' })
  return batch
})

/**
 * The Commit button and Retry failed rows: refuse what cannot run, then
 * enqueue `import.commit` keyed by the batch, so a second press while one is
 * queued or running is refused by pg-boss (`queued: false`), not run twice.
 */
export const requestCommitProgram = Effect.fn('requestCommitProgram')(
  function* (
    input: CommitRequest,
  ): Effect.fn.Return<{ queued: boolean }, ImportFailure> {
    yield* committableBatch(input.batchId, input.onlyFailed)
    const id = yield* Effect.promise(() =>
      enqueue(
        QUEUES.importCommit,
        {
          batchId: input.batchId,
          userId: input.userId,
          onlyFailed: input.onlyFailed,
        },
        { singletonKey: input.batchId },
      ),
    )
    if (id !== null) return { queued: true }
    const jobs = yield* Effect.promise(() =>
      jobsByKey(QUEUES.importCommit, input.batchId),
    )
    if (jobs?.some((j) => isLive(j.state))) return { queued: false }
    return yield* new ImportRefused({
      reason: 'The worker queue is unreachable — try again in a moment',
    })
  },
)

const isLive = (state: string) =>
  state === 'created' || state === 'retry' || state === 'active'

// ---------------------------------------------------------------------------
// The job's program
// ---------------------------------------------------------------------------

type LoadedRow = {
  rowNum: number
  cells: Array<string>
  plan: RowPlan
  entityId: string | null
  error: string | null
}

/** Everything one run reads once and every row shares. */
type RunContext = {
  batchId: string
  userId: string
  object: MappingObject
  /** Live attributes of the target object, by id. */
  attributes: Map<string, MappingAttribute>
  /** Identity key → the sheet column mapped to it. */
  identityColumns: Array<{ key: CoreIdentityKey; column: number }>
  /** Referenced objects a secondary create may land in, by id. */
  objects: Map<string, { kind: ObjectKind | null }>
  /** Every secondary create the plans carry, by key. */
  creates: Map<string, ImportAlsoCreate>
  /** Secondary creates already made — this run's and earlier runs'. */
  made: Map<string, string>
  /** Spaces a filing may go into: live when the run began. */
  liveSpaces: Set<string>
  /** Each reference's object, by the reference attribute's id. */
  related: Partial<Record<string, RelatedRegistry>>
}

/** Work that must wait for the row's transaction to commit. */
type AfterCommit = () => Promise<void>

type RowWrite = {
  entityId: string
  action: 'attach' | 'create'
  alsoCreated: Record<string, string>
  filed: Array<ImportFiling>
  after: Array<AfterCommit>
}

/** A row's failure reason, as the outcome lane prints it. */
function reasonOf(failure: unknown): string {
  const text =
    failure instanceof AttributeValidationError ||
    failure instanceof EntityNotFound ||
    failure instanceof ObjectRejected
      ? failure.message
      : failure instanceof ImportRefused
        ? failure.reason
        : failure instanceof Error && failure.message !== ''
          ? failure.message
          : 'Could not write this row'
  return text.slice(0, 300)
}

/** A committed row's embeddable values, queued once it has committed. */
const reembedAll =
  (sources: Array<EmbedSource>): AfterCommit =>
  async () => {
    for (const s of sources) await enqueueSourceEmbed(s)
  }

/** `resolveEntity`'s step 3, after the commit — never fatal to the row. */
const resolveSweep =
  (entityId: string, nameNorm: string): AfterCommit =>
  async () => {
    await sweepNameSimilarity(entityId, nameNorm).catch((err: unknown) =>
      console.error('[import] fuzzy sweep failed', err),
    )
  }

/** The object-scoped sweep a custom record's birth runs, after the commit. */
const recordSweep =
  (entityId: string, name: string): AfterCommit =>
  () =>
    Effect.runPromise(sweepRecordName(entityId, name))

const IMPORT_SOURCE = { class: 'import' } as const

/**
 * A secondary create (`alsoCreates`): a record of the referenced
 * object, through that object's own creator, inside the row's transaction.
 */
async function makeSecondary(
  tx: Tx,
  ctx: RunContext,
  entry: ImportAlsoCreate,
): Promise<{ id: string; created: boolean; after: Array<AfterCommit> }> {
  const plan = entry.plan
  const kind = ctx.objects.get(entry.objectId)?.kind ?? null
  const values = relatedSlugPatch(ctx.related[entry.attributeId], plan.patch)
  if (plan.creator === 'resolveEntity') {
    if (kind !== 'company' && kind !== 'person')
      throw new Error('The referenced object is not a company or a person')
    const out = await resolveEntityInTx(tx, {
      kind,
      name: plan.name ?? undefined,
      keys: plan.identity,
      source: IMPORT_SOURCE,
      createdBy: ctx.userId,
      values,
      valuesSource: 'import',
      batchId: ctx.batchId,
    })
    const after = [reembedAll(out.reembed), () => emitDomainEvent(out.emit)]
    if (out.sweepName !== null)
      after.push(resolveSweep(out.entityId, out.sweepName))
    // Born since the preview: the row's fields fill its blanks, as on any attach.
    if (out.action === 'attached' && Object.keys(values).length > 0)
      after.push(...(await fillRelated(tx, ctx, out.entityId, values)))
    return { id: out.entityId, created: out.action === 'created', after }
  }
  if (plan.creator === 'createRecordProgram') {
    for (const [key, value] of Object.entries(plan.identity))
      if (key === 'domain' || key === 'linkedin')
        values[IDENTITY_KEY_ATTRIBUTES[key].slug] = value
    const out = await Effect.runPromise(
      createRecordInTxProgram(tx, {
        objectId: entry.objectId,
        name: plan.name ?? '',
        values,
        actor: { type: 'user', id: ctx.userId },
        source: 'import',
        batchId: ctx.batchId,
      }),
    )
    return {
      id: out.id,
      created: true,
      after: [reembedAll(out.reembed), recordSweep(out.id, out.name)],
    }
  }
  throw new Error('A deal is born with its company — import Deals separately')
}

/**
 * A record this transaction created takes the day the sheet says it was
 * made: its creation time, and the history its birth wrote — its values'
 * events and its `….created` line. Rows this transaction wrote carry
 * `now()`, the transaction's start, which is how they are told from older
 * ones. Noon UTC keeps the day the same day in every timezone, and a day
 * that is today never lands later than now.
 */
async function backdate(tx: Tx, entityId: string, day: string): Promise<void> {
  const at = sql`least(${`${day}T12:00:00Z`}::timestamptz, now())`
  await tx.update(entity).set({ createdAt: at }).where(eq(entity.id, entityId))
  await tx
    .update(attributeEvent)
    .set({ at })
    .where(
      and(
        eq(attributeEvent.entityId, entityId),
        sql`${attributeEvent.at} = now()`,
      ),
    )
  await tx
    .update(activity)
    .set({ at })
    .where(
      and(
        or(
          eq(activity.subjectEntityId, entityId),
          eq(activity.objectEntityId, entityId),
        ),
        like(activity.verb, '%.created'),
        sql`${activity.at} = now()`,
      ),
    )
}

/** A referenced record's patch by slug, over its object's live registry. */
function relatedSlugPatch(
  related: RelatedRegistry | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [attributeId, value] of Object.entries(patch)) {
    const def = related?.attributes.find(
      (a) => a.id === attributeId && !a.archived,
    )
    if (def) out[def.slug] = value
  }
  return out
}

/**
 * The row's fields for a record it found: values by slug, its identity keys
 * as the attributes that hold them (a list where the attribute holds many).
 */
function fillPatch(
  related: RelatedRegistry | undefined,
  fill: NonNullable<Extract<ImportReference, { to: 'record' }>['fill']>,
): Record<string, unknown> {
  const out = relatedSlugPatch(related, fill.patch)
  for (const [key, value] of Object.entries(fill.identity)) {
    const def = related?.attributes.find(
      (a) => a.options.identityKey === key && !a.archived,
    )
    if (def) out[def.slug] = def.options.multi === true ? [value] : value
  }
  return out
}

/**
 * A found record's blanks, filled from the row: fill-blanks mode, so a value
 * anyone already holds there stays and the row's is dropped.
 */
async function fillRelated(
  tx: Tx,
  ctx: RunContext,
  entityId: string,
  patch: Record<string, unknown>,
): Promise<Array<AfterCommit>> {
  const set = await setValuesInTx(tx, {
    entityId,
    patch,
    actor: { type: 'user', id: ctx.userId },
    source: 'import',
    batchId: ctx.batchId,
    fillBlanks: true,
  })
  return [reembedAll(set.reembed)]
}

/**
 * A deal row's people work at its company: each person the row makes or
 * finds takes the company in their Companies when they hold none.
 */
async function linkPeopleToCompany(
  tx: Tx,
  ctx: RunContext,
  people: ReadonlyArray<string>,
  companyId: string,
): Promise<Array<AfterCommit>> {
  const after: Array<AfterCommit> = []
  for (const personId of new Set(people))
    after.push(
      ...(await fillRelated(tx, ctx, personId, { companies: [companyId] })),
    )
  return after
}

/** The row's identity cells as the sheet spelled them — its creator normalises. */
function rawIdentity(
  ctx: RunContext,
  rows: ReadonlyArray<LoadedRow>,
): Partial<Record<CoreIdentityKey, string>> {
  const out: Partial<Record<CoreIdentityKey, string>> = {}
  for (const row of rows)
    for (const { key, column } of ctx.identityColumns) {
      if (out[key] !== undefined || row.plan.identity[key] === undefined)
        continue
      const raw = (row.cells.at(column) ?? '').trim()
      if (raw !== '') out[key] = raw
    }
  return out
}

/**
 * The patch as `setValues` takes it — by slug, over the live registry. An
 * attribute archived since the preview is left out rather than failing the
 * row: the plan was written against a registry that has since moved.
 */
function slugPatch(
  ctx: RunContext,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [attributeId, value] of Object.entries(patch)) {
    const def = ctx.attributes.get(attributeId)
    if (def) out[def.slug] = value
  }
  return out
}

/**
 * The row's filings, by hand, of `entityId` into each live space the plan
 * names. A space already holding it writes nothing. Returns the filings
 * inserted.
 */
async function fileRecord(
  tx: Tx,
  ctx: RunContext,
  entityId: string,
  plan: RowPlan,
  after: Array<AfterCommit>,
): Promise<Array<ImportFiling>> {
  const wanted = (plan.spaces ?? []).filter((id) => ctx.liveSpaces.has(id))
  const filed: Array<ImportFiling> = []
  for (const spaceId of wanted) {
    const out = await tagByHand(tx, { entityId, spaceId, actorId: ctx.userId })
    if (!out.tagged) continue
    filed.push({ entityId, spaceId })
    // A plugin's event job still hears the filing; auto-enrich does not, or
    // a large import would queue one paid run per company filed.
    after.push(() => emitDomainEvent(out.emit, { autoEnrich: false }))
  }
  return filed
}

/**
 * One row, inside its transaction: the record and its values, then its
 * filings — of the record, or of a deal's company.
 */
async function writeRow(
  tx: Tx,
  ctx: RunContext,
  plan: RowPlan,
  rows: ReadonlyArray<LoadedRow>,
): Promise<RowWrite> {
  const write = await writeRecord(tx, ctx, plan, rows)
  // A deal row files the deal and its company; never its people.
  const filed = await fileRecord(tx, ctx, write.entityId, plan, write.after)
  if (write.companyId !== null && write.companyId !== write.entityId)
    filed.push(
      ...(await fileRecord(tx, ctx, write.companyId, plan, write.after)),
    )
  return {
    entityId: write.entityId,
    action: write.action,
    alsoCreated: write.alsoCreated,
    filed,
    after: write.after,
  }
}

/**
 * One row's record, inside its transaction: secondary creates, the record,
 * the references, the values. `rows` is the survivor first, then the rows
 * folded into it, in sheet order. A deal names its company, which its
 * filings go to.
 */
async function writeRecord(
  tx: Tx,
  ctx: RunContext,
  plan: RowPlan,
  rows: ReadonlyArray<LoadedRow>,
): Promise<Omit<RowWrite, 'filed'> & { companyId: string | null }> {
  // The batch cannot have moved under the run: a mapping change or a new
  // decision takes this row lock and returns the batch to `staged`.
  const status = (
    await tx
      .select({ status: importBatch.status })
      .from(importBatch)
      .where(eq(importBatch.id, ctx.batchId))
      .for('share')
  ).at(0)?.status
  if (status !== 'planned' && status !== 'committed')
    throw new ImportRefused({ reason: 'The import changed during the commit' })

  const after: Array<AfterCommit> = []
  const alsoCreated: Record<string, string> = {}
  // Records this row creates that take a created day, dated once all is written.
  const dated: Array<{ id: string; day: string }> = []
  const finish = async <T>(write: T): Promise<T> => {
    for (const d of dated) await backdate(tx, d.id, d.day)
    return write
  }
  const own = (id: string) => {
    if (plan.createdAt !== undefined) dated.push({ id, day: plan.createdAt })
  }

  // 1. Secondary creates this row's references need and nobody has made.
  const refIds = new Map<string, string>()
  for (const key of createKeysOf(plan)) {
    const made = ctx.made.get(key)
    if (made !== undefined) {
      refIds.set(key, made)
      continue
    }
    const entry = ctx.creates.get(key)
    if (!entry)
      throw new Error('A record this row references was never planned')
    const out = await makeSecondary(tx, ctx, entry)
    after.push(...out.after)
    alsoCreated[key] = out.id
    refIds.set(key, out.id)
    const day = entry.plan.createdAt ?? plan.createdAt
    if (out.created && day !== undefined) dated.push({ id: out.id, day })
  }

  // The row's fields for each record a reference found fill its blanks.
  for (const ref of plan.references ?? []) {
    if (ref.to !== 'record' || ref.fill === undefined) continue
    const fill = fillPatch(ctx.related[ref.attributeId], ref.fill)
    if (Object.keys(fill).length > 0)
      after.push(...(await fillRelated(tx, ctx, ref.entityId, fill)))
  }

  // 2. The references: a hit is already in the patch; a create lands now.
  const patch: Record<string, unknown> = { ...plan.patch }
  for (const ref of plan.references ?? []) {
    if (ref.to !== 'create' || ref.attributeId in patch) continue
    const id = refIds.get(ref.key)
    const def = ctx.attributes.get(ref.attributeId)
    if (id === undefined || !def) continue
    patch[ref.attributeId] = def.options.multi ? [id] : id
  }
  const values = slugPatch(ctx, patch)
  const actor = { type: 'user' as const, id: ctx.userId }
  const identity = rawIdentity(ctx, rows)

  // 3. The record. A row matched by name lands on that record: no creator
  // finds by name, so the plan's match is the one the commit keeps.
  if (
    plan.verdict === 'attach' &&
    plan.matchedOn?.kind === 'name' &&
    plan.entityId !== undefined
  ) {
    const entityId = await canonicalId(plan.entityId)
    // A name is a weaker match than a domain or an address, so the row
    // fills what the record leaves blank and overwrites nothing it holds.
    const set = await setValuesInTx(tx, {
      entityId,
      patch: values,
      actor,
      source: 'import',
      batchId: ctx.batchId,
      fillBlanks: true,
    })
    after.push(reembedAll(set.reembed))
    return finish({
      entityId,
      action: 'attach' as const,
      alsoCreated,
      after,
      companyId: null,
    })
  }

  // Otherwise through the creator the plan named, with its values.
  const kind = ctx.object.kind
  if (plan.creator === 'resolveEntity') {
    if (kind !== 'company' && kind !== 'person')
      throw new Error('This object is not a company or a person')
    const out = await resolveEntityInTx(tx, {
      kind,
      name: plan.name ?? undefined,
      keys: identity,
      source: IMPORT_SOURCE,
      createdBy: ctx.userId,
      values,
      valuesSource: 'import',
      batchId: ctx.batchId,
    })
    after.push(reembedAll(out.reembed), () => emitDomainEvent(out.emit))
    if (out.sweepName !== null)
      after.push(resolveSweep(out.entityId, out.sweepName))
    if (out.action === 'attached') {
      // The birth values ride the create; an attach writes them here.
      const set = await setValuesInTx(tx, {
        entityId: out.entityId,
        patch: values,
        actor,
        source: 'import',
        batchId: ctx.batchId,
      })
      after.push(reembedAll(set.reembed))
    } else own(out.entityId)
    return finish({
      entityId: out.entityId,
      action: out.action === 'attached' ? 'attach' : 'create',
      alsoCreated,
      after,
      companyId: null,
    })
  }
  if (plan.creator === 'dealBirth') {
    const { company, stage, ...rest } = values
    if (typeof company !== 'string') throw new Error('A deal needs its company')
    const people = rest.people
    if (Array.isArray(people))
      after.push(
        ...(await linkPeopleToCompany(
          tx,
          ctx,
          people.filter((p) => typeof p === 'string'),
          company,
        )),
      )
    const deal = await Effect.runPromise(
      birthDealProgram(
        {
          name: plan.name ?? '',
          companyId: company,
          stage: typeof stage === 'string' ? stage : undefined,
          values: rest,
          actorId: ctx.userId,
          source: 'import',
          batchId: ctx.batchId,
        },
        tx,
      ),
    )
    own(deal.id)
    return finish({
      entityId: deal.id,
      action: 'create' as const,
      alsoCreated,
      after,
      companyId: company,
    })
  }
  const backing: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(identity))
    if (key === 'domain' || key === 'linkedin')
      backing[IDENTITY_KEY_ATTRIBUTES[key].slug] = value
  const record = await Effect.runPromise(
    createRecordInTxProgram(tx, {
      objectId: ctx.object.id,
      name: plan.name ?? '',
      values: { ...values, ...backing },
      actor,
      source: 'import',
      batchId: ctx.batchId,
    }),
  )
  after.push(reembedAll(record.reembed), recordSweep(record.id, record.name))
  own(record.id)
  return finish({
    entityId: record.id,
    action: 'create' as const,
    alsoCreated,
    after,
    companyId: null,
  })
}

/** The plan as stored after the commit: intent, plus what happened. */
function committedPlan(plan: RowPlan, write: RowWrite): RowPlan {
  const out: RowPlan = { ...plan }
  if (write.action !== plan.verdict) out.committedAs = write.action
  const made = { ...plan.alsoCreated, ...write.alsoCreated }
  if (Object.keys(made).length > 0) out.alsoCreated = made
  if (write.filed.length > 0) out.filed = write.filed
  return out
}

const loadRows = (batchId: string) =>
  query(() =>
    db
      .select({
        rowNum: importRow.rowNum,
        cells: importRow.cells,
        plan: importRow.plan,
        entityId: importRow.entityId,
        error: importRow.error,
      })
      .from(importRow)
      .where(eq(importRow.batchId, batchId))
      .orderBy(asc(importRow.rowNum))
      .then((rows) =>
        // A ledger plan is not this path's: its events commit through
        // `commitLedgerProgram`, and a records batch holds none.
        rows.flatMap((r): Array<LoadedRow> =>
          r.plan && !('kind' in r.plan) ? [{ ...r, plan: r.plan }] : [],
        ),
      ),
  )

/** The objects a secondary create may land in, with their core kinds. */
const loadObjects = (ids: Array<string>) =>
  query(async () => {
    if (ids.length === 0) return new Map<string, { kind: ObjectKind | null }>()
    const rows = await db
      .select({
        id: objectDef.id,
        slug: objectDef.slug,
        isSystem: objectDef.isSystem,
      })
      .from(objectDef)
      .where(inArray(objectDef.id, ids))
    return new Map(rows.map((r) => [r.id, { kind: coreKindOf(r) }]))
  })

/**
 * `import.commit`'s program. Refuses a batch that cannot commit; answers a
 * committed batch asked again with a run that wrote nothing; otherwise walks
 * the rows in sheet order and commits each landing row in its own
 * transaction. The batch is `committed` once a full run has walked every
 * row — failures stay on their rows, for `onlyFailed` to re-run.
 */
export const commitImportProgram = Effect.fn('commitImportProgram')(function* (
  input: CommitRequest,
): Effect.fn.Return<CommitRun, ImportFailure> {
  const batch = yield* committableBatch(input.batchId, input.onlyFailed)
  // A ledger batch's rows are portfolio events.
  if (batch.mode === 'ledger') return yield* commitLedgerProgram(batch, input)
  if (batch.targetObjectId === null)
    return yield* new ImportRefused({
      reason: 'Pick the object this import fills before committing it',
    })
  const rows = yield* loadRows(batch.id)
  const run = emptyRun()

  if (batch.status === 'committed' && !input.onlyFailed) {
    run.unchanged = rows.filter((r) => r.entityId !== null).length
    return run
  }

  const object = yield* mappingObjectOf(batch.targetObjectId)
  const width = batch.header?.length ?? rows.at(0)?.cells.length ?? 0
  const mapping: Mapping = fitMapping(batch.mapping ?? [], width)
  const identityColumns: Array<{ key: CoreIdentityKey; column: number }> = []
  mapping.forEach((t, column) => {
    if (t.target === 'identity') identityColumns.push({ key: t.key, column })
  })
  const creates = new Map<string, ImportAlsoCreate>()
  const made = new Map<string, string>()
  for (const row of rows) {
    for (const entry of row.plan.alsoCreates ?? [])
      if (!creates.has(entry.key)) creates.set(entry.key, entry)
    for (const [key, id] of Object.entries(row.plan.alsoCreated ?? {}))
      made.set(key, id)
  }
  // A create another row's reference names, but no row carries, still has
  // its plan on the reference itself.
  for (const row of rows)
    for (const ref of row.plan.references ?? [])
      if (ref.to === 'create' && !creates.has(ref.key))
        creates.set(ref.key, {
          key: ref.key,
          column: ref.column,
          attributeId: ref.attributeId,
          objectId: ref.objectId,
          plan: {
            verdict: 'create',
            creator: ref.creator,
            name: ref.createName,
            patch: ref.patch ?? {},
            identity: ref.identity,
            errors: [],
            skippedCells: [],
          },
        })
  const ctx: RunContext = {
    batchId: batch.id,
    userId: input.userId,
    object,
    attributes: new Map(
      object.registry.attributes
        .filter((a) => !a.archived)
        .map((a) => [a.id, a]),
    ),
    identityColumns,
    objects: yield* loadObjects([
      ...new Set([...creates.values()].map((c) => c.objectId)),
    ]),
    creates,
    made,
    liveSpaces: rows.some((r) => r.plan.spaces !== undefined)
      ? new Set((yield* liveImportSpaces()).map((s) => s.id))
      : new Set(),
    related: object.registry.related ?? {},
  }

  const byNum = new Map(rows.map((r) => [r.rowNum, r]))
  const folds = foldMerged(rows)

  for (const row of rows) {
    if (row.entityId !== null) {
      run.unchanged += 1
      continue
    }
    if (row.plan.verdict === 'skip' && row.plan.skipReason === undefined) {
      yield* query(() =>
        db
          .update(importRow)
          .set({ plan: { ...row.plan, skipReason: SKIP_BOTH_REASON } })
          .where(
            and(
              eq(importRow.batchId, batch.id),
              eq(importRow.rowNum, row.rowNum),
            ),
          ),
      )
      continue
    }
    const fold = folds.get(row.rowNum)
    if (!fold) continue
    if (input.onlyFailed && row.error === null) continue
    const members = [
      row,
      ...fold.folded.flatMap((n) => {
        const r = byNum.get(n)
        return r ? [r] : []
      }),
    ]
    const outcome = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          const write = await writeRow(tx, ctx, fold.plan, members)
          await tx
            .update(importRow)
            .set({
              entityId: write.entityId,
              error: null,
              plan: committedPlan(row.plan, write),
            })
            .where(
              and(
                eq(importRow.batchId, batch.id),
                eq(importRow.rowNum, row.rowNum),
              ),
            )
          if (fold.folded.length > 0)
            await tx
              .update(importRow)
              .set({ entityId: write.entityId, error: null })
              .where(
                and(
                  eq(importRow.batchId, batch.id),
                  inArray(importRow.rowNum, fold.folded),
                ),
              )
          return write
        }),
      catch: (cause) => cause,
    }).pipe(Effect.result)

    if (outcome._tag === 'Failure') {
      const reason = reasonOf(outcome.failure)
      yield* query(() =>
        db
          .update(importRow)
          .set({ error: reason })
          .where(
            and(
              eq(importRow.batchId, batch.id),
              eq(importRow.rowNum, row.rowNum),
            ),
          ),
      )
      run.failed += 1
      continue
    }
    const write = outcome.success
    for (const [key, id] of Object.entries(write.alsoCreated)) made.set(key, id)
    for (const step of write.after)
      yield* Effect.promise(() =>
        step().catch((err: unknown) =>
          console.error('[import] after-commit step failed', err),
        ),
      )
    if (write.action === 'attach') run.attached += 1
    else run.written += 1
  }

  if (!input.onlyFailed && batch.status === 'planned')
    yield* query(() =>
      db
        .update(importBatch)
        .set({ status: 'committed', committedAt: new Date() })
        .where(
          and(eq(importBatch.id, batch.id), eq(importBatch.status, 'planned')),
        ),
    )
  return run
})

// ---------------------------------------------------------------------------
// The receipt
// ---------------------------------------------------------------------------

/** Rows the receipt draws before its `+ N more` fold. */
export const RECEIPT_ROWS = 200

export const RECEIPT_FILTERS = ['all', 'failed'] as const

export type ReceiptFilter = (typeof RECEIPT_FILTERS)[number]

export type ReceiptRow = {
  rowNum: number
  name: string | null
  verdict: ImportVerdict
  outcome: CommitOutcome
  /** The record the row wrote or landed on, with where it lives. */
  record: { name: string; href: string | null } | null
}

export type ImportReceiptView = {
  status: ImportBatchStatus
  committedAt: string | null
  counts: CommitCounts
  /** A commit of this batch is queued or running (pg-boss, keyed by the batch). */
  running: boolean
  /** The latest `import.commit` attempt for this batch, off `job_run`. */
  lastRun: {
    status: JobRunStatus
    line: string | null
    durationMs: number | null
    startedAt: string
  } | null
  rows: Array<ReceiptRow>
  /** Rows the filter matches in all. */
  matching: number
  filter: ReceiptFilter
  /** The object written into; `slug` builds a custom object's list path. */
  object: { kind: ObjectKind | null; plural: string; slug: string | null }
  /** A ledger batch's half: its strip, missing rates and void note. */
  ledger: LedgerReceipt | null
  /** Each space the batch filed into; empty when it filed none. */
  spaces: Array<ReceiptSpace>
}

/**
 * The batch page after Commit: the strip's counts off `import_row`, whether
 * a run is live off pg-boss, the last run's line off `job_run`, and the
 * first rows with their outcomes — every part read from the database, so
 * reopening the page recovers exactly where the commit is. Null while the
 * batch has not been committed and no commit has started.
 */
export const loadImportReceiptProgram = Effect.fn('loadImportReceiptProgram')(
  function* (input: {
    batchId: string
    filter: ReceiptFilter
  }): Effect.fn.Return<ImportReceiptView | null, ImportFailure> {
    const batch = yield* query(() =>
      db
        .select()
        .from(importBatch)
        .where(eq(importBatch.id, input.batchId))
        .then((rows) => rows.at(0)),
    )
    if (!batch) return yield* new ImportNotFound()
    if (batch.mode === 'records' && batch.targetObjectId === null) return null
    const inBatch = eq(importRow.batchId, batch.id)
    const tally = yield* query(() =>
      db
        .select({
          written: sql<number>`count(*) filter (where ${importRow.entityId} is not null and ${importRow.verdict} in ('attach', 'create') and coalesce(${importRow.plan} ->> 'committedAs', ${importRow.verdict}) = 'create')::int`,
          attached: sql<number>`count(*) filter (where ${importRow.entityId} is not null and ${importRow.verdict} in ('attach', 'create') and coalesce(${importRow.plan} ->> 'committedAs', ${importRow.verdict}) = 'attach')::int`,
          failed: sql<number>`count(*) filter (where ${importRow.error} is not null)::int`,
          remaining: sql<number>`count(*) filter (where ${importRow.entityId} is null and ${importRow.error} is null and ${importRow.verdict} in ('attach', 'create'))::int`,
        })
        .from(importRow)
        .where(inBatch)
        .then(
          (r) =>
            r.at(0) ?? { written: 0, attached: 0, failed: 0, remaining: 0 },
        ),
    )
    const jobs = yield* Effect.promise(() =>
      jobsByKey(QUEUES.importCommit, batch.id),
    )
    const running = jobs?.some((j) => isLive(j.state)) ?? false
    const started = tally.written + tally.attached + tally.failed > 0
    if (batch.status !== 'committed' && !running && !started) return null

    const prefix = runLinePrefix(batch.id)
    const last = yield* query(() =>
      db
        .select({
          status: jobRun.status,
          summary: jobRun.summary,
          error: jobRun.error,
          durationMs: jobRun.durationMs,
          startedAt: jobRun.startedAt,
        })
        .from(jobRun)
        .where(
          and(
            eq(jobRun.queue, QUEUES.importCommit),
            or(
              like(jobRun.summary, `${prefix}%`),
              like(jobRun.error, `%${prefix}%`),
            ),
          ),
        )
        .orderBy(desc(jobRun.startedAt))
        .limit(1)
        .then((r) => r.at(0)),
    )

    const where = and(
      inBatch,
      input.filter === 'failed' ? isNotNull(importRow.error) : undefined,
    )
    const found = yield* query(() =>
      db
        .select({
          rowNum: importRow.rowNum,
          plan: importRow.plan,
          entityId: importRow.entityId,
          error: importRow.error,
          recordName: entity.canonicalName,
          recordKind: entity.kind,
          objectSlug: objectDef.slug,
        })
        .from(importRow)
        .leftJoin(entity, eq(entity.id, importRow.entityId))
        .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
        .where(where)
        .orderBy(asc(importRow.rowNum))
        .limit(RECEIPT_ROWS),
    )
    const matching = yield* query(() =>
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(importRow)
        .where(where)
        .then((r) => r.at(0)?.n ?? 0),
    )
    const targetObjectId = batch.targetObjectId
    const object =
      targetObjectId === null
        ? undefined
        : yield* query(() =>
            db
              .select({
                slug: objectDef.slug,
                plural: objectDef.plural,
                isSystem: objectDef.isSystem,
              })
              .from(objectDef)
              .where(eq(objectDef.id, targetObjectId))
              .then((r) => r.at(0)),
          )
    const ledger =
      batch.mode === 'ledger' ? yield* loadLedgerReceiptProgram(batch.id) : null
    return {
      status: batch.status,
      committedAt: batch.committedAt?.toISOString() ?? null,
      counts: tally,
      running,
      lastRun: last
        ? {
            status: last.status,
            line: lineOf(prefix, last.summary ?? last.error),
            durationMs: last.durationMs,
            startedAt: last.startedAt.toISOString(),
          }
        : null,
      rows: found.flatMap((r): Array<ReceiptRow> => {
        if (!r.plan) return []
        const outcome = commitOutcomeOf({
          plan: r.plan,
          entityId: r.entityId,
          error: r.error,
        })
        return [
          {
            rowNum: r.rowNum,
            name: r.plan.name,
            verdict: r.plan.verdict,
            outcome,
            record:
              r.entityId !== null &&
              r.recordName !== null &&
              r.recordKind !== null
                ? {
                    name: r.recordName,
                    // A ledger row's events live on the company's holding.
                    href:
                      outcome.kind === 'appended'
                        ? `/portfolio/${outcome.holdingId}`
                        : recordPath({
                            kind: r.recordKind,
                            id: r.entityId,
                            objectSlug: r.objectSlug,
                          }),
                  }
                : null,
          },
        ]
      }),
      matching,
      filter: input.filter,
      object: {
        kind: object ? coreKindOf(object) : null,
        plural: object?.plural ?? 'records',
        slug: object?.slug ?? null,
      },
      ledger,
      spaces:
        batch.mode === 'records' ? yield* loadReceiptSpaces(batch.id) : [],
    }
  },
)

/** The run's line without the batch id it was found by. */
function lineOf(prefix: string, text: string | null): string | null {
  if (text === null) return null
  const at = text.indexOf(prefix)
  return at === -1 ? text : text.slice(0, at) + text.slice(at + prefix.length)
}
