import { Effect, Schema } from 'effect'
import { and, eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { duplicateCandidate } from '@spaces/db/schema'
import { SuggestionNotOpen } from '@spaces/core/writes/suggestions/propose'
import { auth } from '#/lib/auth'
import {
  acceptColumnProgram,
  acceptProgram,
  rejectProgram,
  suggestionMessage,
} from '#/lib/ai/propose'
import {
  addProposedOptionProgram,
  attributeRunMessage,
} from '#/lib/ai/attribute-run'
import { applyCardProgram, skipCardProgram } from '#/lib/ask/card-store'
import { askMessage } from '#/lib/ask/threads'
import { rememberForMeProgram } from '#/lib/ask/remember'
import {
  filingsMessage,
  removeImportFilingsProgram,
} from '#/lib/import/filings'
import {
  markPlacementWrongProgram,
  pinPlacementProgram,
  placementMessage,
} from '#/lib/spaces/placement'
import { FilingNotFound } from '@spaces/core/writes/filings/write'
import { logFailure } from '#/lib/failures'
import { readHeldBeacon } from './held'
import type { HeldDecision } from './held'

/**
 * The server half of the undo hold: the programs a held decision runs, and
 * the beacon route that runs every decision still held when the page went.
 * The server fns behind each verb run these same programs.
 */

/** The pair's update did not land; the cause is for the server log. */
export class DuplicateDismissFailed extends Schema.TaggedError<DuplicateDismissFailed>()(
  'DuplicateDismissFailed',
  { cause: Schema.Defect() },
) {
  override message = 'Could not dismiss the pair'
}

/**
 * Dismiss a duplicate pair. Only an open pair closes, so a pair merged or
 * dismissed meanwhile keeps its own outcome; false when it was not open.
 */
export const dismissDuplicateProgram = Effect.fn('dismissDuplicateProgram')(
  function* (
    candidateId: string,
    actorId: string,
  ): Effect.fn.Return<boolean, DuplicateDismissFailed> {
    const closed = yield* Effect.tryPromise({
      try: () =>
        db
          .update(duplicateCandidate)
          .set({
            status: 'dismissed',
            resolvedBy: actorId,
            resolvedAt: new Date(),
          })
          .where(
            and(
              eq(duplicateCandidate.id, candidateId),
              eq(duplicateCandidate.status, 'open'),
            ),
          )
          .returning({ id: duplicateCandidate.id }),
      catch: (cause) => new DuplicateDismissFailed({ cause }),
    })
    return closed.length > 0
  },
)

/** How one held decision ended on the server. */
export type HeldOutcome =
  { ok: true; already: boolean } | { ok: false; message: string }

const done = (already: boolean): HeldOutcome => ({ ok: true, already })
const refused = (message: string): HeldOutcome => ({ ok: false, message })

/**
 * A failure as the person sees it, its cause logged first: past the hold no
 * server fn is left to log it. A refusal carries no cause and logs nothing.
 */
const failed = (failure: unknown, message: string) =>
  Effect.sync(() => {
    logFailure(failure)
    return refused(message)
  })

/** Who a held decision runs as; an option is a registry change, admins only. */
export type HeldActor = { id: string; admin: boolean }

/**
 * Run one held decision as the actor, never failing: a decision another hand
 * made first is `already`, a refusal carries the sentence the server fn
 * would have thrown.
 */
export const runHeldDecisionProgram = Effect.fn('runHeldDecisionProgram')(
  function* (decision: HeldDecision, by: HeldActor) {
    const actorId = by.id
    const actor = { type: 'user', id: actorId } as const
    switch (decision.verb) {
      case 'accept':
      case 'dismiss': {
        const r = yield* Effect.result(
          decision.verb === 'accept'
            ? Effect.asVoid(acceptProgram(decision.id, actor))
            : Effect.asVoid(rejectProgram(decision.id, actor)),
        )
        if (r._tag === 'Success') return done(false)
        return r.failure instanceof SuggestionNotOpen
          ? done(true)
          : yield* failed(r.failure, suggestionMessage(r.failure))
      }
      case 'accept-column': {
        const r = yield* Effect.result(
          acceptColumnProgram({
            attributeSlug: decision.attributeSlug,
            actorId,
            ...(decision.runId === null ? {} : { runId: decision.runId }),
          }),
        )
        return r._tag === 'Success'
          ? done(false)
          : yield* failed(r.failure, suggestionMessage(r.failure))
      }
      case 'accept-group':
      case 'dismiss-group': {
        // Each row on its own, never one transaction: one refused row
        // neither rolls back nor stops the others.
        const results = yield* Effect.forEach(decision.ids, (id) =>
          Effect.result(
            decision.verb === 'accept-group'
              ? Effect.asVoid(acceptProgram(id, actor))
              : Effect.asVoid(rejectProgram(id, actor)),
          ),
        )
        const refusals = results.flatMap((r) =>
          r._tag === 'Failure' && !(r.failure instanceof SuggestionNotOpen)
            ? [r.failure]
            : [],
        )
        const first = refusals.at(0)
        if (first === undefined)
          return done(results.every((r) => r._tag === 'Failure'))
        return yield* failed(
          first,
          `${String(refusals.length)} of ${String(results.length)} could not be ${decision.verb === 'accept-group' ? 'accepted' : 'dismissed'}: ${suggestionMessage(first)}`,
        )
      }
      case 'dismiss-duplicate': {
        const r = yield* Effect.result(
          dismissDuplicateProgram(decision.candidateId, actorId),
        )
        return r._tag === 'Success'
          ? done(!r.success)
          : yield* failed(r.failure, r.failure.message)
      }
      case 'apply-card':
      case 'skip-card': {
        const program =
          decision.verb === 'apply-card' ? applyCardProgram : skipCardProgram
        const r = yield* Effect.result(program(actorId, decision.suggestionId))
        return r._tag === 'Success'
          ? done(false)
          : yield* failed(r.failure, askMessage(r.failure))
      }
      case 'add-option': {
        if (!by.admin) return refused('Admins only')
        const r = yield* Effect.result(
          addProposedOptionProgram(
            decision.suggestionId,
            decision.label,
            actorId,
          ),
        )
        return r._tag === 'Success'
          ? done(false)
          : yield* failed(r.failure, attributeRunMessage(r.failure))
      }
      case 'remove-import-filings': {
        const r = yield* Effect.result(
          removeImportFilingsProgram({
            batchId: decision.batchId,
            spaceId: decision.spaceId,
            actorId,
          }),
        )
        return r._tag === 'Success'
          ? done(r.success.removed === 0)
          : yield* failed(r.failure, filingsMessage(r.failure))
      }
      case 'keep-placement':
      case 'wrong-placement': {
        const verdict = {
          entityId: decision.entityId,
          spaceId: decision.spaceId,
          actorId,
        }
        const r = yield* Effect.result(
          decision.verb === 'keep-placement'
            ? Effect.map(pinPlacementProgram(verdict), (k) => !k.kept)
            : Effect.as(markPlacementWrongProgram(verdict), false),
        )
        if (r._tag === 'Success') return done(r.success)
        // A filing gone meanwhile was settled by another hand.
        return r.failure instanceof FilingNotFound
          ? done(true)
          : yield* failed(r.failure, placementMessage(r.failure))
      }
      case 'remember': {
        const r = yield* Effect.result(
          rememberForMeProgram(actorId, {
            sentence: decision.sentence,
            replaces: decision.replaces,
          }),
        )
        return r._tag === 'Success'
          ? done(!r.success.written)
          : yield* failed(r.failure, r.failure.message)
      }
    }
  },
)

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/**
 * `POST /api/held-decisions`: the signed-in user's session, the body, then
 * each decision in order, one at a time. An anonymous request writes
 * nothing.
 */
export const heldDecisionsResponseProgram = Effect.fn(
  'heldDecisionsResponseProgram',
)(
  function* (request: Request) {
    const session = yield* Effect.tryPromise(() =>
      auth.api.getSession({ headers: request.headers }),
    )
    if (!session) return new Response('Unauthorized', { status: 401 })
    const decisions = yield* Effect.tryPromise(() => request.json()).pipe(
      Effect.map(readHeldBeacon),
      Effect.orElseSucceed(() => null),
    )
    if (decisions === null) return new Response('Bad request', { status: 400 })
    const outcomes = yield* Effect.forEach(decisions, (d) =>
      runHeldDecisionProgram(d, {
        id: session.user.id,
        admin: session.user.role === 'admin',
      }),
    )
    return json({ outcomes }, 200)
  },
  Effect.catch(() =>
    Effect.succeed(new Response('Unavailable', { status: 503 })),
  ),
)

/** The route's whole body. */
export const handleHeldDecisionsRequest = (
  request: Request,
): Promise<Response> => Effect.runPromise(heldDecisionsResponseProgram(request))
