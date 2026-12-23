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
 * on `kind`: a re-check of the space, or an import whose batch report
 * offered the question for the companies no label placed.
 *
 * One decoder, three readers, as the identity and document-kind payloads:
 * `proposeProgram` holds a new row to it, the accept path reads it back
 * before tagging, and the inbox card draws it.
 */

const uuid = text({ format: 'uuid' })

const recheckOrigin = object(
  { kind: oneOf(['recheck']), spaceId: uuid, lineId: nullable(uuid) },
  { strict: true },
)

/**
 * A re-check's origin, the only one a removal's payload takes: only a
 * re-check asks whether a filed company still belongs.
 */
export const spaceOriginSchema = tagged('kind', {
  // A re-check of the space after its criteria changed, and the criteria
  // line it was asked against; null when the space had none.
  recheck: recheckOrigin,
})

/** Which space-wide question asked a space tag. */
export const spaceTagOriginSchema = tagged('kind', {
  recheck: recheckOrigin,
  // The space question asked of a company an import created or attached;
  // the batch names the file its Review head reads.
  import: object({ kind: oneOf(['import']), batchId: uuid }, { strict: true }),
})

export const spaceTagPayloadSchema = object(
  {
    spaceId: uuid,
    label: text({ trim: true, min: 1, max: 1000 }),
    confidence: Schema.optional(number({ min: 0, max: 1 })),
    origin: Schema.optional(spaceTagOriginSchema),
  },
  { strict: true },
)

/** A re-check of a space, against the criteria line it was asked under. */
export type RecheckOrigin = {
  kind: 'recheck'
  spaceId: string
  lineId: string | null
}

/** An import's offer of the space question, by its batch. */
export type ImportOrigin = { kind: 'import'; batchId: string }

/** Where a space-wide proposal came from. */
export type SpaceTagOrigin = RecheckOrigin | ImportOrigin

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
    ...(origin === undefined ? {} : { origin: originOf(origin) }),
  }
}

/** A decoded origin, rebuilt key by key so an absent key stays absent. */
function originOf(
  origin:
    | { kind: 'recheck'; spaceId: string; lineId: string | null }
    | { kind: 'import'; batchId: string },
): SpaceTagOrigin {
  return origin.kind === 'recheck'
    ? { kind: 'recheck', spaceId: origin.spaceId, lineId: origin.lineId }
    : { kind: 'import', batchId: origin.batchId }
}
