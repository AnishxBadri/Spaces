import { Schema } from 'effect'
import {
  nullable,
  number,
  object,
  oneOf,
  readFirst,
  tagged,
  text,
} from './decode'

/**
 * The `suggestion(kind: 'space_tag')` payload: one space a record
 * may belong in, as the classify lane read it off the live space tree.
 * Accepting writes `entity_space(source: 'ai', confidence)` for the record
 * and this space, by the accepter.
 *
 * `label` is the space's path as the tree named it when the suggestion was
 * made ("Energy / Storage / Grid batteries") — what the inbox card shows. It
 * is display only: the accept reads `spaceId`, and refuses a space that has
 * gone since.
 *
 * `origin` says which space-wide question asked it. Absent, the proposal is
 * a record's own (its `Suggest spaces`) and stays on that record's card; a
 * proposal with an origin stands under its space in Review. Discriminated
 * on `kind`, so a second origin is a new member, not a new field.
 *
 * One decoder, three readers, as the identity and document-kind payloads:
 * `proposeProgram` holds a new row to it, the accept path reads it back
 * before tagging, and the inbox card draws it.
 */

const uuid = text({ format: 'uuid' })

/** Which space-wide question asked; a removal's payload carries it too. */
export const spaceOriginSchema = tagged('kind', {
  // A re-check of the space after its criteria changed, and the criteria
  // line it was asked against; null when the space had none.
  recheck: object(
    { kind: oneOf(['recheck']), spaceId: uuid, lineId: nullable(uuid) },
    { strict: true },
  ),
})

export const spaceTagPayloadSchema = object(
  {
    spaceId: uuid,
    label: text({ trim: true, min: 1, max: 1000 }),
    confidence: Schema.optional(number({ min: 0, max: 1 })),
    origin: Schema.optional(spaceOriginSchema),
  },
  { strict: true },
)

/** Where a space-wide proposal came from. */
export type SpaceTagOrigin = {
  kind: 'recheck'
  spaceId: string
  lineId: string | null
}

/**
 * Spelled out rather than the schema's type: an absent key is absent, so
 * the payload is JSON by type.
 */
export type SpaceTagPayload = {
  spaceId: string
  label: string
  confidence?: number
  origin?: SpaceTagOrigin
}

/** A stored payload read as a space tag, or null when it is not one. */
export function readSpaceTagPayload(raw: unknown): SpaceTagPayload | null {
  const parsed = readFirst(spaceTagPayloadSchema, raw)
  if (!parsed.success) return null
  const { spaceId, label, confidence, origin } = parsed.data
  return {
    spaceId,
    label,
    ...(confidence === undefined ? {} : { confidence }),
    ...(origin === undefined
      ? {}
      : {
          origin: {
            kind: origin.kind,
            spaceId: origin.spaceId,
            lineId: origin.lineId,
          },
        }),
  }
}
