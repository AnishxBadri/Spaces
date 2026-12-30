import { list, object, readFirst, text } from './decode'
import { proposedCriteria, proposedName } from './space-propose'

/**
 * The `suggestion(kind: 'space_split')` payload: a crowded space and the
 * child it has earned, drafted from a group of its own companies that
 * stands apart from the rest. It sits on no record. Accepting creates the
 * child under `parent` with `criteria` as its live line, and moves each
 * listed company's filing from the parent into it.
 *
 * - `parent.label` is the parent's path when proposed, display only; the
 *   accept reads `parent.spaceId` and refuses a parent gone since.
 * - `companies` is the group most central first: the order the accept
 *   marks examples in. Their names are as read when proposed.
 *
 * One decoder, three readers: the proposer, the accept (and an admin's
 * rewording through it again), and the Review card.
 */

const uuid = text({ format: 'uuid' })

/** The fewest companies filed directly in a space before a split is looked for. */
export const SPLIT_SPACE_MIN = 12

/** The fewest companies a split moves: a smaller group has not earned a child. */
export const SPLIT_GROUP_MIN = 3

export const spaceSplitPayloadSchema = object(
  {
    name: proposedName,
    criteria: proposedCriteria,
    parent: object(
      { spaceId: uuid, label: text({ trim: true, min: 1, max: 1000 }) },
      { strict: true },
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
      words: 'a proposed split moves at least one company',
    },
  },
)

export type SpaceSplitPayload = {
  name: string
  criteria: string
  parent: { spaceId: string; label: string }
  companies: Array<{ entityId: string; name: string }>
}

/** A stored payload read as a proposed split, or null when it is not one. */
export function readSpaceSplitPayload(raw: unknown): SpaceSplitPayload | null {
  const parsed = readFirst(spaceSplitPayloadSchema, raw)
  if (!parsed.success) return null
  const { name, criteria, parent, companies } = parsed.data
  return {
    name,
    criteria,
    parent: { spaceId: parent.spaceId, label: parent.label },
    companies: companies.map((c) => ({ entityId: c.entityId, name: c.name })),
  }
}
