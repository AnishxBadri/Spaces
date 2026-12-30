import { createServerFn } from '@tanstack/react-start'
import { Schema } from 'effect'
import { groupCallSchema } from '../inbox/held'
import { requireUser } from './shared'
import { input } from './input'

const uuid = Schema.String.check(Schema.isUUID())

/**
 * The suggestion card's two verbs, over the propose programs. Accept writes through the one write path with the
 * signed-in user as actor and the suggestion as the receipt; reject closes
 * the row and writes nothing else, and a rejected row never reappears.
 *
 * The programs' tagged errors carry no sentence a toast can print, so a
 * refusal is rethrown as `suggestionMessage()`'s — that is what the card
 * shows, and the row stays open for the queue.
 */

const byId = Schema.Struct({ id: uuid })

export type { WaitingSuggestion } from '../inbox/queue'

/**
 * Open suggestions on one record by title — the record rail's Waiting
 * section: the count, and the newest few as `Founders from Apollo +3`.
 */
export const listOpenSuggestionTitles = createServerFn()
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { listOpenSuggestionTitlesProgram } = await import('../inbox/queue')
    const { effectFn } = await import('./effect')
    return effectFn(listOpenSuggestionTitlesProgram)(data.entityId, u.id)
  })

export const acceptSuggestion = createServerFn({ method: 'POST' })
  .validator(input(byId))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { acceptProgram, suggestionMessage } = await import('../ai/propose')
    const { effectFn } = await import('./effect')
    const accepted = await effectFn(acceptProgram)(data.id, {
      type: 'user',
      id: u.id,
    }).catch((err: unknown) => {
      throw new Error(suggestionMessage(err))
    })
    // An "add X?" card's company: the card shows its enrich state after.
    const added =
      accepted.kind === 'add_record'
        ? {
            entityId: accepted.resolved.entityId,
            created: accepted.resolved.action === 'created',
          }
        : null
    return { ok: true, added }
  })

/**
 * Accept a proposed space or split, admins only: the space, its criteria
 * line and its companies pinned (or, for a split, moved into it), with the
 * name and criteria as the admin left them. A member is refused before
 * anything is read.
 */
export const acceptSpaceProposal = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        id: uuid,
        name: Schema.String.check(Schema.isMaxLength(1000)),
        criteria: Schema.String.check(Schema.isMaxLength(4000)),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const { acceptSpaceProposalProgram } =
      await import('../spaces/accept-space')
    const { suggestionMessage } = await import('../ai/propose')
    const { Forbidden, Unauthorized } = await import('./shared')
    const { effectFn } = await import('./effect')
    const spaceId = await effectFn(acceptSpaceProposalProgram)(data.id, {
      name: data.name,
      criteria: data.criteria,
    }).catch((err: unknown) => {
      // The session gate's refusal carries its own sentence.
      if (err instanceof Forbidden || err instanceof Unauthorized) throw err
      throw new Error(suggestionMessage(err))
    })
    return { ok: true, spaceId }
  })

export type { BatchOutcome } from '../ai/propose'

/**
 * The two bulk verbs: "accept all on this record" and
 * "accept this column". Each item goes through `acceptProgram` on its own,
 * never one transaction, and the answer is one outcome per item — a failed
 * item carries `suggestionMessage()`'s sentence, and its row stays open.
 */
export const acceptSuggestionsForRecord = createServerFn({ method: 'POST' })
  .validator(input(Schema.Struct({ entityId: uuid })))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { acceptRecordProgram, suggestionMessage } =
      await import('../ai/propose')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(acceptRecordProgram)({
        entityId: data.entityId,
        actorId: u.id,
      })
    } catch (err) {
      throw new Error(suggestionMessage(err))
    }
  })

export const acceptSuggestionColumn = createServerFn({ method: 'POST' })
  .validator(
    input(
      Schema.Struct({
        attributeSlug: Schema.String.check(Schema.isMinLength(1)),
        // A column run's "Accept all": only that run's suggestions.
        runId: Schema.optional(uuid),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { acceptColumnProgram, suggestionMessage } =
      await import('../ai/propose')
    const { effectFn } = await import('./effect')
    try {
      return await effectFn(acceptColumnProgram)({
        attributeSlug: data.attributeSlug,
        actorId: u.id,
        ...(data.runId === undefined ? {} : { runId: data.runId }),
      })
    } catch (err) {
      throw new Error(suggestionMessage(err))
    }
  })

export const rejectSuggestion = createServerFn({ method: 'POST' })
  .validator(input(byId))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { rejectProgram, suggestionMessage } = await import('../ai/propose')
    const { effectFn } = await import('./effect')
    try {
      await effectFn(rejectProgram)(data.id, { type: 'user', id: u.id })
    } catch (err) {
      throw new Error(suggestionMessage(err))
    }
    return { ok: true }
  })

/**
 * A space head's `Accept all` or `Dismiss all`, once its hold runs out:
 * each row through the one accept or reject on its own, at most
 * `GROUP_CALL_MAX` a call; a larger group is several calls. A row decided
 * elsewhere first is passed over; any other refusal throws its sentence.
 */
export const decideSuggestionGroup = createServerFn({ method: 'POST' })
  .validator(input(groupCallSchema))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { runHeldDecisionProgram } = await import('../inbox/held-commit')
    const { effectFn } = await import('./effect')
    const outcome = await effectFn(runHeldDecisionProgram)(
      { verb: data.verb, ids: [...data.ids] },
      { id: u.id, admin: u.role === 'admin' },
    )
    if (!outcome.ok) throw new Error(outcome.message)
    return { ok: true }
  })
