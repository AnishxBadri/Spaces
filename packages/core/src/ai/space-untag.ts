import { Schema } from 'effect'
import { number, object, readFirst, text } from './decode'
import { spaceOriginSchema } from './space-tag'
import type { SpaceTagOrigin } from './space-tag'

/**
 * The `suggestion(kind: 'space_untag')` payload: a space a record is filed
 * in and may no longer belong in. Accepting removes that one filing, by the
 * accepter; nothing removes a filing without that accept.
 *
 * - `label` is the space's path when it was proposed, display only.
 * - `origin` is required: only a space-wide question (a re-check, against
 *   the criteria line it names) proposes a removal, so every one stands
 *   under its space in Review. The run is the row's own `run_id`.
 *
 * One decoder, three readers, as the space tag's: `proposeProgram` holds a
 * new row to it, the accept reads it back, and Review draws it.
 */

const uuid = text({ format: 'uuid' })

export const spaceUntagPayloadSchema = object(
  {
    spaceId: uuid,
    label: text({ trim: true, min: 1, max: 1000 }),
    confidence: Schema.optional(number({ min: 0, max: 1 })),
    origin: spaceOriginSchema,
  },
  { strict: true },
)

/** Spelled out, as `SpaceTagPayload` is: an absent key is absent. */
export type SpaceUntagPayload = {
  spaceId: string
  label: string
  confidence?: number
  origin: SpaceTagOrigin
}

/** A stored payload read as a removal, or null when it is not one. */
export function readSpaceUntagPayload(raw: unknown): SpaceUntagPayload | null {
  const parsed = readFirst(spaceUntagPayloadSchema, raw)
  if (!parsed.success) return null
  const { spaceId, label, confidence, origin } = parsed.data
  return {
    spaceId,
    label,
    ...(confidence === undefined ? {} : { confidence }),
    origin: {
      kind: origin.kind,
      spaceId: origin.spaceId,
      lineId: origin.lineId,
    },
  }
}
