import { Effect } from 'effect'
import { acceptProgram } from '#/lib/ai/propose'
import type { SpaceRevision } from '#/lib/ai/propose'
import { requireAdminProgram } from '#/lib/server/shared'

/**
 * `acceptSpaceProposal`'s body, for a proposed space or split, outside the
 * server-fn module so a test calls it with the request stubbed: the admin
 * gate first, so a member is
 * refused before anything is read, then the accept with the admin's
 * rewording. The accept checks the role again in its own transaction.
 */
export const acceptSpaceProposalProgram = Effect.fn(
  'acceptSpaceProposalProgram',
)(function* (id: string, revise: SpaceRevision) {
  const admin = yield* requireAdminProgram()
  const accepted = yield* acceptProgram(
    id,
    { type: 'user', id: admin.id },
    undefined,
    revise,
  )
  return accepted.kind === 'space_propose' || accepted.kind === 'space_split'
    ? accepted.spaceId
    : null
})
