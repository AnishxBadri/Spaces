import { Effect, Option, Redacted, Schema } from 'effect'
import {
  ConnectionRefused,
  Content,
  Http,
  JobPermanent,
  JobRateLimited,
  JobRetryable,
  Log,
  Secrets,
  definePlugin,
  responseJson,
} from '@spaces/sdk'
import type { HttpResponse, ScheduleInput, ScheduleOutput } from '@spaces/sdk'
import { manifest } from './manifest.ts'
import {
  afterOf,
  cursorOf,
  listUrl,
  meeting,
  meetingsPage,
  recordedNoteOf,
  settingsOf,
} from './meetings.ts'

/** A listing that pages further than this is a provider bug, not a backlog. */
export const MAX_PAGES = 200

/**
 * A non-200 answer as the job's outcome. 401 is a key the member revoked or
 * Fathom refused: `ConnectionRefused`, which marks that member's connection
 * and is never retried. 429 waits out Fathom's `Retry-After`.
 */
type FathomFailure =
  JobRetryable | JobRateLimited | JobPermanent | ConnectionRefused

const refused = (
  response: HttpResponse,
): Effect.Effect<never, FathomFailure> => {
  const { status } = response
  if (status === 401 || status === 403)
    return Effect.fail(
      new ConnectionRefused({
        reason: 'Fathom refused the key: paste a new one',
      }),
    )
  if (status === 429) {
    const seconds = Number(response.headers['retry-after'] ?? '60')
    return Effect.fail(
      new JobRateLimited({
        reason: 'Fathom asked to slow down',
        retryAfterMs: (Number.isFinite(seconds) ? seconds : 60) * 1000,
      }),
    )
  }
  if (status >= 500)
    return Effect.fail(
      new JobRetryable({ reason: `Fathom answered ${status}` }),
    )
  return Effect.fail(new JobPermanent({ reason: `Fathom answered ${status}` }))
}

/**
 * One member's sync: every meeting created since the cursor, page by page,
 * handed to `Content.logRecordedNote` keyed on its `recording_id`; the
 * cursor moves to the newest `created_at` handed over.
 * - The transcript is asked for only when the member opted in.
 * - The host keys each meeting per connection, so a run cut short and
 *   re-run doubles nothing: the cursor only moves when the run finishes.
 * - Fathom's list says nothing of a deleted meeting, so nothing is handed
 *   back as gone; a disconnect removes what the key brought.
 */
export const sync = Effect.fn('fathom.sync')(function* (
  input: ScheduleInput,
): Effect.fn.Return<
  ScheduleOutput,
  FathomFailure,
  Secrets | Http | Content | Log
> {
  if (input.connection === undefined) {
    return yield* new JobPermanent({
      reason: "the host gave no connection: Fathom runs on each member's key",
    })
  }
  const settings = settingsOf(input.connection.settings)
  const key = yield* (yield* Secrets)
    .accessToken()
    .pipe(
      Effect.mapError(
        (e) =>
          new JobPermanent({ reason: `Fathom is not connected: ${e.reason}` }),
      ),
    )
  const http = yield* Http
  const content = yield* Content
  const log = yield* Log
  const headers = {
    accept: 'application/json',
    'x-api-key': Redacted.value(key),
  }
  const get = (url: string): Effect.Effect<unknown, FathomFailure> =>
    http
      .request({ method: 'GET', url, headers })
      .pipe(
        Effect.flatMap((response) =>
          response.status === 200
            ? responseJson(response, url)
            : refused(response),
        ),
      )

  const after = afterOf(input.cursor)
  let newest = after
  const counts = { attached: 0, born: 0, duplicate: 0, skipped: 0 }
  let cursor: string | undefined
  for (let pages = 0; ; pages++) {
    if (pages >= MAX_PAGES)
      return yield* new JobPermanent({
        reason: `Fathom paged past ${MAX_PAGES} pages of meetings`,
      })
    const page = Schema.decodeUnknownOption(meetingsPage)(
      yield* get(listUrl(after, cursor, settings.transcript)),
    )
    if (Option.isNone(page))
      return yield* new JobPermanent({
        reason: 'Fathom returned a page this plugin cannot read',
      })
    for (const item of page.value.items) {
      const read = Schema.decodeUnknownOption(meeting)(item)
      if (Option.isNone(read)) {
        counts.skipped++
        continue
      }
      const created = new Date(Date.parse(read.value.created_at))
      if (Number.isNaN(created.getTime())) {
        counts.skipped++
        continue
      }
      const recorded = recordedNoteOf(read.value, settings)
      if (recorded === null) {
        counts.skipped++
        continue
      }
      const result = yield* content.logRecordedNote(recorded)
      if (result.outcome !== 'removed') counts[result.outcome]++
      const at = created.toISOString()
      if (newest === null || at > newest) newest = at
    }
    const next = page.value.next_cursor
    if (next === null || next === undefined) break
    cursor = next
  }
  yield* log.info('synced', counts)
  return { nextCursor: cursorOf(newest) }
})

export const jobs = { sync }

export default definePlugin({ manifest, jobs })
