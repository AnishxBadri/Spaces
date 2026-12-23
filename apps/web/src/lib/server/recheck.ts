import { createServerFn } from '@tanstack/react-start'
import { Schema } from 'effect'
import { uuidString } from '@spaces/core/attributes/registry'
import { requireUser } from './shared'
import { input } from './input'

/**
 * A space's re-check: the offer the space page draws, the press, and the
 * run's status, polled while one is running. The press enqueues one
 * `space.recheck` job keyed on the space; pg-boss's `singletonKey` refuses
 * a second press while the first is queued or running.
 */

const bySpace = Schema.Struct({ spaceId: uuidString })

export type {
  RecheckEnqueued,
  RecheckOffer,
  RecheckStatus,
} from '../ai/recheck-space'

/** How many companies a press would ask, the live line's date, the answers waiting. */
export const getSpaceRecheck = createServerFn()
  .validator(input(bySpace))
  .handler(async ({ data }) => {
    await requireUser()
    const { recheckOfferProgram } = await import('../ai/recheck-space')
    const { effectFn } = await import('./effect')
    return effectFn(recheckOfferProgram)(data.spaceId)
  })

export const recheckSpace = createServerFn({ method: 'POST' })
  .validator(input(bySpace))
  .handler(async ({ data }) => {
    const u = await requireUser()
    const { pressRecheckProgram } = await import('../ai/recheck-space')
    const { effectFn } = await import('./effect')
    return effectFn(pressRecheckProgram)(data.spaceId, u.id)
  })

/** Where the space's latest re-check stands. */
export const recheckSpaceStatus = createServerFn()
  .validator(input(bySpace))
  .handler(async ({ data }) => {
    await requireUser()
    const { recheckStatusProgram } = await import('../ai/recheck-space')
    const { effectFn } = await import('./effect')
    return effectFn(recheckStatusProgram)(data.spaceId)
  })
