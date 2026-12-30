import { Effect, Schema } from 'effect'
import type { LanguageModel } from 'ai'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, entitySpace, space } from '@spaces/db/schema'
import { Decider, Reader } from '@spaces/core/chain/step'
import type { DecideStepOptions } from '@spaces/core/chain/step'
import { isAppRow } from '@spaces/core/writes/filings/write'
import { deciderOf, memberReader } from '#/lib/ai/chain'
import type { CompleteOptions, CompleteResult } from '#/lib/ai/complete'
import { isLocalProvider } from '#/lib/ai/route'
import type { AiTarget } from '#/lib/ai/route'
import { FAILURE_LINES } from '#/lib/failures'
import { liveSpaceSql } from '../live'
import { decideUnfiledProgram } from '../place-chain'
import type { CompanyResult, EvalReport, EvalSpace, EvalUsage } from './score'

/**
 * The placement eval's run: for each company with a pin, the filing
 * chain's read, shortlist and decision with the company read as filed
 * nowhere, and its answer set beside the pins.
 * - Writes nothing: there is no act step, and every model call is made with
 *   `recordUsage: false`, its usage counted here instead.
 * - Every call goes to `route` with `model`, whatever the database routes;
 *   the cap is still checked.
 * - Companies in id order, so `limit` takes the same ones each run.
 */

export class PlacementEvalReadFailed extends Schema.TaggedError<PlacementEvalReadFailed>()(
  'PlacementEvalReadFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.spaces
}

export type PlacementEvalOptions = {
  /** The member every read is made as. */
  memberId: string
  model: LanguageModel
  route: AiTarget
  /** At most this many companies; null for every one. */
  limit: number | null
}

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new PlacementEvalReadFailed({ cause }),
  })

/** Every live space, by id, with the root above it. */
const readSpaces = read(async (): Promise<Map<string, EvalSpace>> => {
  const rows = await db
    .select({
      id: space.entityId,
      parentId: space.parentId,
      name: entity.canonicalName,
    })
    .from(space)
    .innerJoin(entity, eq(entity.id, space.entityId))
    .where(and(isNull(entity.mergedIntoId), liveSpaceSql))
  const parentOf = new Map(rows.map((r) => [r.id, r.parentId]))
  const rootOf = (id: string): string => {
    let at = id
    for (;;) {
      const parent = parentOf.get(at) ?? null
      if (parent === null || !parentOf.has(parent)) return at
      at = parent
    }
  }
  return new Map(
    rows.map((r) => [r.id, { name: r.name, rootId: rootOf(r.id) }]),
  )
})

/** Each company with a pin in a live space, and those pins, by company id. */
const readPinned = (live: ReadonlyMap<string, EvalSpace>) =>
  read(async () => {
    const rows = await db
      .select({
        companyId: entitySpace.entityId,
        name: entity.canonicalName,
        spaceId: entitySpace.spaceId,
        source: entitySpace.source,
        createdBy: entitySpace.createdBy,
      })
      .from(entitySpace)
      .innerJoin(entity, eq(entity.id, entitySpace.entityId))
      .where(and(eq(entity.kind, 'company'), isNull(entity.mergedIntoId)))
    const companies = new Map<string, { name: string; pins: Array<string> }>()
    for (const r of rows) {
      if (isAppRow(r) || !live.has(r.spaceId)) continue
      const at = companies.get(r.companyId) ?? { name: r.name, pins: [] }
      at.pins.push(r.spaceId)
      companies.set(r.companyId, at)
    }
    return [...companies.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([companyId, c]) => ({ companyId, ...c }))
  })

export const placementEvalProgram = Effect.fn('placementEval')(function* (
  opts: PlacementEvalOptions,
): Effect.fn.Return<EvalReport, PlacementEvalReadFailed> {
  const spaces = yield* readSpaces
  const pinned = yield* readPinned(spaces)
  const chosen = opts.limit === null ? pinned : pinned.slice(0, opts.limit)

  const usage: EvalUsage = {
    calls: 0,
    tokensIn: 0,
    tokensOut: 0,
    tokensCached: 0,
  }
  const counted = (call: CompleteResult) =>
    Effect.sync(() => {
      usage.calls += 1
      usage.tokensIn += call.usage.tokensIn ?? 0
      usage.tokensOut += call.usage.tokensOut ?? 0
      usage.tokensCached += call.usage.tokensCached ?? 0
    })
  const callOptions = (
    o: DecideStepOptions,
  ): Omit<CompleteOptions, 'subject'> => ({
    caller: { type: 'user', id: opts.memberId },
    sensitivity: o.sensitivity.sensitivity,
    ...(o.sensitivity.sensitivity === 'sensitive'
      ? { via: o.sensitivity.via }
      : {}),
    budgetChars: o.budgetChars,
    instructions: o.instructions,
    ...(o.shared === undefined ? {} : { shared: o.shared }),
    ...(o.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: o.maxOutputTokens }),
    model: opts.model,
    route: opts.route,
    recordUsage: false,
  })
  const decider = deciderOf(callOptions, counted)
  const reader = memberReader({ id: opts.memberId })
  const excludeSensitive = !isLocalProvider(opts.route.provider)

  const results: Array<CompanyResult> = []
  for (const c of chosen) {
    const answered = yield* Effect.result(
      decideUnfiledProgram({ companyId: c.companyId, excludeSensitive }).pipe(
        Effect.provideService(Reader, reader),
        Effect.provideService(Decider, decider),
      ),
    )
    const base = { companyId: c.companyId, name: c.name }
    if (answered._tag === 'Failure') {
      results.push({
        kind: 'not_asked',
        ...base,
        why: answered.failure.message,
      })
      continue
    }
    const d = answered.success
    switch (d.skip) {
      case 'no_material':
        results.push({ kind: 'nothing_to_read', ...base })
        break
      case 'sensitive':
        results.push({
          kind: 'not_asked',
          ...base,
          why: 'its material is sensitive and the model is not local',
        })
        break
      // Read unfiled, no check is consulted, so nothing is `unchanged`.
      case 'unchanged':
      case null:
        results.push({
          kind: 'asked',
          ...base,
          pins: c.pins,
          candidates: (d.candidates ?? []).map((x) => x.spaceId),
          placed: d.answers.flatMap((a) =>
            a.strength === 'no'
              ? []
              : [{ spaceId: a.spaceId, strength: a.strength }],
          ),
        })
        break
    }
  }
  return { results, spaces, usage }
})
