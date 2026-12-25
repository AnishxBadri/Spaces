import { Effect, Option, Schema } from 'effect'
import type { JsonObject, RecordedNote } from '@spaces/sdk'

/**
 * Fathom's meetings, read and turned into recorded notes. Pure: no port, no
 * clock — the job decides what to fetch and where to send it.
 */

export const FATHOM_API = 'https://api.fathom.ai/external/v1'

/** `schema`, or `fallback` when the key is missing or holds anything else. */
const orElse = <
  TSchema extends Schema.Top & { readonly DecodingServices: never },
>(
  schema: TSchema,
  fallback: TSchema['Type'] & TSchema['Encoded'],
) =>
  schema.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(fallback)),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  )

/**
 * The member's choices, as the host hands them over: only the transcript
 * opt-in means anything here, since Fathom has no folders and no typed notes.
 */
const settingsShape = Schema.Struct({
  transcript: orElse(Schema.Boolean, false),
})

export type MeetingSettings = { readonly transcript: boolean }

export const settingsOf = (settings: JsonObject): MeetingSettings => ({
  transcript: Schema.decodeUnknownSync(settingsShape)(settings).transcript,
})

/**
 * The cursor: the newest `created_at` handed over, so the next run asks only
 * for meetings created after it.
 */
const cursorShape = Schema.Struct({ after: Schema.NonEmptyString })

export const afterOf = (cursor: string | null): string | null => {
  if (cursor === null) return null
  try {
    const parsed = Schema.decodeUnknownOption(cursorShape)(JSON.parse(cursor))
    return Option.isSome(parsed) ? parsed.value.after : null
  } catch {
    return null
  }
}

export const cursorOf = (after: string | null): string | null =>
  after === null ? null : JSON.stringify({ after })

const invitee = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
})

/** The fields of a listed meeting this plugin reads. */
export const meeting = Schema.Struct({
  recording_id: Schema.Int,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  meeting_title: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  share_url: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.NonEmptyString,
  scheduled_start_time: Schema.optional(Schema.NullOr(Schema.String)),
  scheduled_end_time: Schema.optional(Schema.NullOr(Schema.String)),
  recording_start_time: Schema.optional(Schema.NullOr(Schema.String)),
  recording_end_time: Schema.optional(Schema.NullOr(Schema.String)),
  calendar_invitees: Schema.Array(invitee).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  calendar_invitees_domains_type: Schema.optional(Schema.NullOr(Schema.String)),
  default_summary: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        markdown_formatted: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  transcript: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          speaker: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                display_name: Schema.optional(Schema.NullOr(Schema.String)),
              }),
            ),
          ),
          text: Schema.String,
        }),
      ),
    ),
  ),
})

export type Meeting = typeof meeting.Type

/** One page of meetings; items are read one by one so a bad one is skipped alone. */
export const meetingsPage = Schema.Struct({
  items: Schema.Array(Schema.Unknown).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  next_cursor: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
})

/** Fathom's word for a meeting every invitee of which is in the recorder's own organisation. */
const ONLY_INTERNAL = 'only_internal'

/**
 * A page of the member's meetings created after `after`, with the summary
 * and, only when opted in, the transcript. Only meetings with somebody from
 * outside are asked for: Fathom has no folder a member could tick, and a
 * recording of the team talking among itself is not the workspace's to hold.
 */
export const listUrl = (
  after: string | null,
  cursor: string | undefined,
  transcript: boolean,
) => {
  const query = new URLSearchParams({
    include_summary: 'true',
    calendar_invitees_domains_type: 'one_or_more_external',
  })
  if (transcript) query.set('include_transcript', 'true')
  if (after !== null) query.set('created_after', after)
  if (cursor !== undefined) query.set('cursor', cursor)
  return `${FATHOM_API}/meetings?${query.toString()}`
}

const instant = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

const present = (value: string | null | undefined): string | undefined =>
  value === null || value === undefined || value.trim() === ''
    ? undefined
    : value

/**
 * A listed meeting as the recorded note the host takes. Fathom knows no
 * calendar event id, so the host matches by time and attendees. `raw` is
 * the meeting's shared fields only: the transcript never goes into a receipt.
 */
export const recordedNoteOf = (
  m: Meeting,
  settings: MeetingSettings,
): RecordedNote | null => {
  const startedAt =
    instant(m.recording_start_time) ??
    instant(m.scheduled_start_time) ??
    instant(m.created_at)
  if (startedAt === null) return null
  // The list is asked for outside meetings only; one that answers internal
  // anyway is left where it is.
  if (m.calendar_invitees_domains_type === ONLY_INTERNAL) return null
  const endedAt = instant(m.recording_end_time) ?? instant(m.scheduled_end_time)
  const title = present(m.title) ?? present(m.meeting_title)
  const summary = present(m.default_summary?.markdown_formatted)
  const webUrl = present(m.share_url)
  const recordingUrl = present(m.url)
  const transcript = settings.transcript
    ? present(
        (m.transcript ?? [])
          .map((t) => {
            const speaker = present(t.speaker?.display_name)
            return speaker === undefined ? t.text : `${speaker}: ${t.text}`
          })
          .join('\n'),
      )
    : undefined
  const attendees = m.calendar_invitees.flatMap((a) => {
    const email = present(a.email)
    if (email === undefined) return []
    const name = present(a.name)
    return [{ email, ...(name === undefined ? {} : { name }) }]
  })
  return {
    _tag: 'recorded-note',
    providerNoteId: String(m.recording_id),
    startedAt,
    attendees,
    ...(title === undefined ? {} : { title }),
    ...(endedAt === null || endedAt < startedAt ? {} : { endedAt }),
    ...(summary === undefined ? {} : { summary }),
    ...(transcript === undefined ? {} : { transcript }),
    ...(webUrl === undefined ? {} : { webUrl }),
    ...(recordingUrl === undefined ? {} : { recordingUrl }),
    raw: {
      recording_id: m.recording_id,
      title: title ?? null,
      created_at: m.created_at,
      recording_start_time: m.recording_start_time ?? null,
      recording_end_time: m.recording_end_time ?? null,
      share_url: webUrl ?? null,
      url: recordingUrl ?? null,
      attendees: attendees.map((a) => a.email),
      summary_markdown: summary ?? null,
    },
  }
}
