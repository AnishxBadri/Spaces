import { list, nullable, object, readFirst, text } from './decode'

/**
 * The `suggestion(kind: 'space_propose')` payload: a space the map is
 * missing, drafted from companies that were read and fit no space. It sits
 * on no record. Accepting creates the space under `parent` (or at the top),
 * writes `criteria` as its live line, and pins every company, marking the
 * first five examples.
 *
 * - `parent.label` is the parent's path when proposed, display only; the
 *   accept reads `parent.spaceId` and refuses a parent gone since.
 * - `companies` is the group in the proposer's order, most central first:
 *   the order the accept marks examples in. Their names are as read when
 *   proposed; the accept reads the ids.
 *
 * One decoder, three readers: the proposer holds a new row to it, the
 * accept reads it back (and an admin's reworded name and criteria through
 * it again), and the Review card draws it.
 */

/** A criteria line drafted for a new space is one sentence or two: 280 at most. */
export const PROPOSED_CRITERIA_MAX = 280

/** A space's name, as the rename writer holds it. */
export const PROPOSED_NAME_MAX = 120

const uuid = text({ format: 'uuid' })

export const proposedName = text({ trim: true, min: 1, max: PROPOSED_NAME_MAX })
export const proposedCriteria = text({
  trim: true,
  min: 1,
  max: PROPOSED_CRITERIA_MAX,
})

export const spaceProposePayloadSchema = object(
  {
    name: proposedName,
    criteria: proposedCriteria,
    parent: nullable(
      object(
        { spaceId: uuid, label: text({ trim: true, min: 1, max: 1000 }) },
        { strict: true },
      ),
    ),
    companies: list(
      object(
        { entityId: uuid, name: text({ min: 1, max: 1000 }) },
        { strict: true },
      ),
      { max: 500 },
    ),
  },
  {
    strict: true,
    rule: {
      holds: (p) => Array.isArray(p.companies) && p.companies.length > 0,
      words: 'a proposed space names at least one company',
    },
  },
)

export type ProposedCompany = { entityId: string; name: string }

export type SpaceProposePayload = {
  name: string
  criteria: string
  parent: { spaceId: string; label: string } | null
  companies: Array<ProposedCompany>
}

/** A stored payload read as a proposed space, or null when it is not one. */
export function readSpaceProposePayload(
  raw: unknown,
): SpaceProposePayload | null {
  const parsed = readFirst(spaceProposePayloadSchema, raw)
  if (!parsed.success) return null
  const { name, criteria, parent, companies } = parsed.data
  return {
    name,
    criteria,
    parent:
      parent === null ? null : { spaceId: parent.spaceId, label: parent.label },
    companies: companies.map((c) => ({ entityId: c.entityId, name: c.name })),
  }
}

/**
 * Whether a group of `size` has grown by half since a proposal of
 * `dismissed` companies was dismissed: at least `ceil(dismissed × 1.5)`,
 * so a dismissed two comes back at three, a dismissed one at two.
 */
export const grownByHalf = (size: number, dismissed: number): boolean =>
  size >= Math.ceil(dismissed * 1.5)

/** An earlier proposal as the proposer weighs a group against it. */
export type PriorProposal = {
  status: 'open' | 'rejected'
  companies: ReadonlyArray<string>
}

/**
 * Whether a group is held back by an earlier proposal of the same group. A
 * proposal is the same group when they share any company. An open one
 * holds it back while it waits; a dismissed one until the group has grown
 * by half of that proposal's size. An accepted one never does: its
 * companies are filed and fit nowhere no longer.
 */
export function heldBack(
  group: ReadonlyArray<string>,
  priors: ReadonlyArray<PriorProposal>,
): boolean {
  const mine = new Set(group)
  return priors.some(
    (p) =>
      p.companies.some((id) => mine.has(id)) &&
      (p.status === 'open' || !grownByHalf(group.length, p.companies.length)),
  )
}
