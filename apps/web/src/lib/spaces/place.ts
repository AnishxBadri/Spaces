import { Effect, Schema } from 'effect'
import type { LanguageModel } from 'ai'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { aiRun, entity, entitySpace } from '@spaces/db/schema'
import { Reader } from '@spaces/core/chain/step'
import type { StepFailed } from '@spaces/core/chain/step'
import { readPlacementCheck } from '@spaces/core/writes/filings/check'
import type { PlacementOutcome } from '@spaces/core/writes/filings/check'
import { failStopped, memberReader, runChainProgram } from '#/lib/ai/chain'
import { completeMessage, laneTargetProgram } from '#/lib/ai/complete'
import { excludeSensitiveProgram } from '#/lib/ai/route'
import type { RouteReadFailed } from '#/lib/ai/route'
import type { RunWriteFailed } from '#/lib/ai/run'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import type {
  SensitivityEntityNotFound,
  SensitivityReadFailed,
} from '#/lib/ai/sensitivity-for'
import { FAILURE_LINES } from '#/lib/failures'
import { placementLine } from './place-line'
import { enqueueProposeSpacesProgram } from './propose-space-enqueue'
import { enqueueSplitSpacesProgram } from './split-space-enqueue'
import {
  PLACE_CHAIN,
  PLACE_CHAIN_NAME,
  readPlacementProgram,
} from './place-chain'
import type { PlaceOutput } from './place-chain'

/**
 * `entity.place`'s body: the filing chain run for one company as one member.
 * - With no model routed to `classify` it does nothing, and filing is by
 *   hand. A sensitive company on a cloud route is skipped, as Suggest spaces
 *   refuses it.
 * - Before a run is opened, the chain's own read: with both hashes as the
 *   last check left them, nothing is asked and no run is recorded.
 * - The cap parks the run; the outcome says so and nothing is retried. A
 *   company has one parked run at most: a newer run supersedes it.
 * - A run that fails (a provider error, an unreadable answer) fails here
 *   too, so its job fails and the press shows it as an error.
 * - Every result carries the line the job reports and the press toasts.
 * - A run that finds the company fits no space sends `space.propose`; one
 *   that files it sends `space.split` for each crowded space it filed in.
 */

export class PlaceReadFailed extends Schema.TaggedError<PlaceReadFailed>()(
  'PlaceReadFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.spaces
}

/** The run itself failed: a provider error, an unreadable answer, a write. */
export class PlaceRunFailed extends Schema.TaggedError<PlaceRunFailed>()(
  'PlaceRunFailed',
  { message: Schema.String, runId: Schema.String },
) {}

export type PlaceFailure =
  | PlaceRunFailed
  | PlaceReadFailed
  | RouteReadFailed
  | RunWriteFailed
  | StepFailed
  | SensitivityReadFailed
  | SensitivityEntityNotFound

/** The sentence a failed run reports. */
export function placeMessage(failure: PlaceFailure): string {
  switch (failure._tag) {
    case 'PlaceRunFailed':
      return failure.message
    case 'PlaceReadFailed':
      return 'Could not read the company or its filings'
    case 'RouteReadFailed':
    case 'RunWriteFailed':
      return completeMessage(failure)
    case 'StepFailed':
      return failure.message
    case 'SensitivityReadFailed':
      return 'Could not read the company’s sensitivity'
    case 'SensitivityEntityNotFound':
      return 'That company is gone'
  }
}

export type PlaceCompanyInput = {
  companyId: string
  /** The member the chain runs as: every read is theirs. */
  memberId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
  jobRunId?: string
}

export type PlaceStatus =
  | PlacementOutcome
  | 'unchanged'
  | 'not_company'
  | 'unrouted'
  | 'sensitive'
  | 'parked'

export type PlaceResult = {
  status: PlaceStatus
  /** What the run did, in a sentence: the job's summary and the press's toast. */
  line: string
  /** The run, when one was opened. */
  runId: string | null
}

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new PlaceReadFailed({ cause }),
  })

/** The company the run is for: a merged record's survivor, or null when gone. */
const companyOf = (entityId: string) =>
  read(async () => {
    const row = (
      await db
        .select({
          id: entity.id,
          kind: entity.kind,
          mergedIntoId: entity.mergedIntoId,
        })
        .from(entity)
        .where(eq(entity.id, entityId))
    ).at(0)
    if (row === undefined) return null
    if (row.mergedIntoId === null) return row
    return (
      (
        await db
          .select({
            id: entity.id,
            kind: entity.kind,
            mergedIntoId: entity.mergedIntoId,
          })
          .from(entity)
          .where(eq(entity.id, row.mergedIntoId))
      ).at(0) ?? null
    )
  })

/** The names of the spaces the app has the company placed in now. */
export const placedNow = (companyId: string) =>
  read(async () => {
    const rows = await db
      .select({ name: entity.canonicalName, spaceId: entitySpace.spaceId })
      .from(entitySpace)
      .innerJoin(entity, eq(entity.id, entitySpace.spaceId))
      .where(
        and(
          eq(entitySpace.entityId, companyId),
          eq(entitySpace.source, 'ai'),
          isNull(entitySpace.createdBy),
        ),
      )
      .orderBy(entitySpace.placedAt, entitySpace.spaceId)
    return rows.map((r) => r.name)
  })

const SENSITIVE_LINE =
  'Its material is sensitive and classify is not routed to a local model; left as it is'

/** The company's runs of the filing chain the cap parked. */
const parkedRuns = (companyId: string) =>
  read(async () => {
    const rows = await db
      .select({ id: aiRun.id })
      .from(aiRun)
      .where(
        and(
          eq(aiRun.task, PLACE_CHAIN_NAME),
          eq(aiRun.entityId, companyId),
          eq(aiRun.status, 'parked'),
        ),
      )
      .orderBy(aiRun.id)
    return rows.map((r) => r.id)
  })

/** The line for a run that asked nothing: the filing as the last check left it. */
const standingLine = Effect.fn('place.standingLine')(function* (
  companyId: string,
) {
  const last = yield* read(() => readPlacementCheck(db, companyId))
  return placementLine(last?.outcome ?? 'no_match', yield* placedNow(companyId))
})

/** A finished run's result, by what its act step did. */
const doneResult = Effect.fn('place.doneResult')(function* (
  companyId: string,
  out: PlaceOutput,
  runId: string,
) {
  switch (out.outcome) {
    case 'unchanged':
    case 'superseded': {
      const unchanged: PlaceResult = {
        status: 'unchanged',
        line: yield* standingLine(companyId),
        runId,
      }
      return unchanged
    }
    case 'sensitive': {
      const sensitive: PlaceResult = {
        status: 'sensitive',
        line: SENSITIVE_LINE,
        runId,
      }
      return sensitive
    }
    case 'placed':
    case 'no_match':
    case 'no_material': {
      const decided: PlaceResult = {
        status: out.outcome,
        line: placementLine(
          out.outcome,
          out.placed.map((p) => p.name),
        ),
        runId,
      }
      return decided
    }
  }
})

export const placeCompanyProgram = Effect.fn('placeCompany')(function* (
  input: PlaceCompanyInput,
): Effect.fn.Return<PlaceResult, PlaceFailure> {
  const company = yield* companyOf(input.companyId)
  if (company === null || company.kind !== 'company')
    return {
      status: 'not_company',
      line: 'Only a company is placed',
      runId: null,
    }
  const sensitivity = yield* sensitivityFor(company.id)
  const target = yield* Effect.result(
    laneTargetProgram('classify', {
      sensitivity: sensitivity.sensitivity,
      ...(sensitivity.sensitivity === 'sensitive'
        ? { via: sensitivity.via }
        : {}),
    }),
  )
  if (target._tag === 'Failure') {
    const failure = target.failure
    switch (failure._tag) {
      case 'LaneNotRouted':
        return {
          status: 'unrouted',
          line: 'No model is routed to classify; file it by hand',
          runId: null,
        }
      case 'SensitiveRouteRefused':
        return {
          status: 'sensitive',
          line: completeMessage(failure),
          runId: null,
        }
      case 'RouteReadFailed':
        return yield* failure
    }
  }
  const chainInput = {
    companyId: company.id,
    excludeSensitive: yield* excludeSensitiveProgram(
      'classify',
      sensitivity.sensitivity,
    ),
  }
  const member = { id: input.memberId }
  const before = yield* readPlacementProgram(chainInput).pipe(
    Effect.provideService(Reader, memberReader(member)),
  )
  if (before.skip === 'unchanged')
    return {
      status: 'unchanged',
      line: yield* standingLine(company.id),
      runId: null,
    }
  if (before.skip === 'sensitive')
    return { status: 'sensitive', line: SENSITIVE_LINE, runId: null }
  // One stopped run per company: a run the cap parked read what is now
  // stale, so this one supersedes it rather than queueing beside it.
  for (const parked of yield* parkedRuns(company.id))
    yield* failStopped(parked, 'Superseded by a newer placement run')
  const outcome = yield* runChainProgram(
    PLACE_CHAIN,
    { member, entityId: company.id, input: chainInput },
    {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.jobRunId === undefined ? {} : { jobRunId: input.jobRunId }),
    },
  )
  switch (outcome.status) {
    case 'done': {
      const result = yield* doneResult(
        company.id,
        outcome.output,
        outcome.runId,
      )
      // A company that fits no space may be the start of a missing one.
      if (result.status === 'no_match')
        yield* enqueueProposeSpacesProgram(input.memberId)
      // A space that gained a company may have earned a child.
      yield* enqueueSplitSpacesProgram(
        input.memberId,
        outcome.output.placed.map((p) => p.spaceId),
      )
      return result
    }
    case 'parked':
      return { status: 'parked', line: outcome.message, runId: outcome.runId }
    case 'waiting':
      // The chain has no ask step; a waiting run is a bug, reported as one.
      return yield* new PlaceRunFailed({
        message: 'The placement run is waiting on a card it never opens',
        runId: outcome.runId,
      })
    case 'failed':
      return yield* new PlaceRunFailed({
        message: outcome.error,
        runId: outcome.runId,
      })
  }
})
