import { Schema } from 'effect'
import { object, oneOf, readFirst, tagged, text } from './decode'

/**
 * The `suggestion(kind: 'guidance_line')` payload: a memory an assistant or
 * Ask offers, waiting on a person's tap. Accepting writes it through the
 * memory writer by the accepter, or, with `replaces`, changes that line.
 *
 * `for` says who it is for. A space's `label` is its path as named when the
 * offer was made (`Energy › Storage`) and `replaces.text` the wording it
 * would replace: both display only. The accept reads the ids and refuses a
 * space archived or a line ended since.
 *
 * One decoder, three readers: the offer is held to it when proposed, the
 * accept path reads it back, and the queue's words draw it.
 */

const uuid = text({ format: 'uuid' })

/** The longest sentence an offer carries; the writer holds the same bound. */
const SENTENCE_MAX = 280

const forSchema = tagged('kind', {
  fund: object({ kind: oneOf(['fund']) }, { strict: true }),
  space: object(
    {
      kind: oneOf(['space']),
      spaceId: uuid,
      label: text({ trim: true, min: 1, max: 1000 }),
    },
    { strict: true },
  ),
  person: object(
    { kind: oneOf(['person']), userId: text({ min: 1, max: 200 }) },
    { strict: true },
  ),
})

export const guidanceLinePayloadSchema = object(
  {
    text: text({ trim: true, min: 1, max: SENTENCE_MAX }),
    for: forSchema,
    replaces: Schema.optional(
      object(
        {
          lineId: uuid,
          text: text({ trim: true, min: 1, max: SENTENCE_MAX }),
        },
        { strict: true },
      ),
    ),
  },
  { strict: true },
)

/** Who an offer is for. */
export type GuidanceLineFor =
  | { kind: 'fund' }
  | { kind: 'space'; spaceId: string; label: string }
  | { kind: 'person'; userId: string }

/** Spelled out: an absent `replaces` is absent, so the payload is JSON by type. */
export type GuidanceLinePayload = {
  text: string
  for: GuidanceLineFor
  replaces?: { lineId: string; text: string }
}

/** The decoded fields as the payload type, dropping an undefined `replaces`. */
export function guidanceLinePayloadOf(decoded: {
  text: string
  for: GuidanceLineFor
  replaces?: { lineId: string; text: string } | undefined
}): GuidanceLinePayload {
  const { replaces, ...rest } = decoded
  const whom: GuidanceLineFor =
    rest.for.kind === 'space'
      ? {
          kind: 'space',
          spaceId: rest.for.spaceId,
          label: rest.for.label,
        }
      : rest.for.kind === 'person'
        ? { kind: 'person', userId: rest.for.userId }
        : { kind: 'fund' }
  const base = { text: rest.text, for: whom }
  return replaces === undefined
    ? base
    : { ...base, replaces: { lineId: replaces.lineId, text: replaces.text } }
}

/** A stored payload read as an offered memory, or null when it is not one. */
export function readGuidanceLinePayload(
  raw: unknown,
): GuidanceLinePayload | null {
  const parsed = readFirst(guidanceLinePayloadSchema, raw)
  return parsed.success ? guidanceLinePayloadOf(parsed.data) : null
}
