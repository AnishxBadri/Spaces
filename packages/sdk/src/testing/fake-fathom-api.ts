import type { JsonObject, JsonValue } from '../contract.ts'
import type { FetchLike } from './fake-drive-api.ts'

/**
 * Fathom's external API, in process: a `fetch`-shaped function the
 * recorder's real HTTP code runs against — the member's meetings page by
 * page, one recording's transcript, and webhook registration.
 *
 * - One key is accepted (`X-Api-Key: accessToken`); any other answers 401,
 *   as does every request once `revoke` is called.
 * - Each `include_*` flag is honoured: a field not asked for is absent, so a
 *   transcript nobody opted into is asserted never sent by reading the body.
 * - `rateLimit(true)` answers every call 429 with `Retry-After`; `limits`
 *   enforces Fathom's own windows (60 calls a minute, 30 when the summary or
 *   transcript is included) over `clock`.
 * - Every request is recorded with its path and query.
 */

export const FATHOM_API = 'https://api.fathom.ai/external/v1'

/** The key the fake accepts unless given another. Not a key. */
export const FAKE_FATHOM_KEY = 'fth_fake_member_key'

/** The member the key belongs to; Fathom's API never says so itself. */
export const FAKE_FATHOM_OWNER = 'anish@fund.example'

/** The member's team at Fathom. */
export const FAKE_FATHOM_TEAM = 'Investing'

export type FakeFathomPerson = {
  readonly name: string
  readonly email: string
}

export type FakeFathomTranscriptLine = {
  readonly speaker: string
  /** The invitee the speaker matched, when Fathom matched one. */
  readonly email?: string
  readonly text: string
  /** `HH:MM:SS` into the recording. */
  readonly timestamp: string
}

export type FakeFathomActionItem = {
  readonly description: string
  readonly timestamp: string
  readonly assignee?: FakeFathomPerson
}

export type FakeFathomMeeting = {
  /** Fathom's only id. */
  readonly recordingId: number
  readonly title: string
  /** The calendar event's own title; `title` when absent. */
  readonly meetingTitle?: string
  readonly createdAt: string
  readonly scheduledStart: string
  readonly scheduledEnd: string
  readonly recordingStart: string
  readonly recordingEnd: string
  readonly invitees: ReadonlyArray<FakeFathomPerson>
  readonly recordedBy: FakeFathomPerson & { readonly team: string | null }
  readonly transcriptLanguage?: string
  readonly transcript: ReadonlyArray<FakeFathomTranscriptLine>
  /** Markdown; an empty string is a meeting with no summary yet. */
  readonly summary: string
  readonly actionItems: ReadonlyArray<FakeFathomActionItem>
  readonly highlights: ReadonlyArray<{
    readonly text: string
    readonly timestamp: string
  }>
  readonly crmCompanies?: ReadonlyArray<string>
}

/** One request the fake received. `path` is relative to `FATHOM_API`. */
export type FathomApiRequest = {
  readonly method: string
  readonly url: string
  readonly path: string
  /** Each name once; a repeated `name[]` keeps every value, comma-joined. */
  readonly query: { readonly [name: string]: string | undefined }
}

/** A webhook registered through `POST /webhooks`. */
export type FakeFathomWebhook = {
  readonly id: string
  readonly destinationUrl: string
  readonly triggeredFor: ReadonlyArray<string>
  readonly includeTranscript: boolean
  readonly includeSummary: boolean
  readonly includeActionItems: boolean
  readonly includeCrmMatches: boolean
  /** `whsec_<base64>`: what the sender signs with. */
  readonly secret: string
}

export type FakeFathomApi = {
  readonly fetch: FetchLike
  readonly requests: ReadonlyArray<FathomApiRequest>
  readonly accessToken: string
  readonly meetings: () => ReadonlyArray<FakeFathomMeeting>
  readonly webhooks: () => ReadonlyArray<FakeFathomWebhook>
  /** Adds or replaces a meeting, by `recordingId`. */
  readonly put: (meeting: FakeFathomMeeting) => void
  /** Deletes a meeting: it is listed nowhere from now on. */
  readonly remove: (recordingId: number) => void
  /** Every call answers 429 with `Retry-After` while on. */
  readonly rateLimit: (on: boolean) => void
  /** Forgets every request recorded so far. */
  readonly clearRequests: () => void
  /** The key is revoked: every later request is a 401. */
  readonly revoke: () => void
}

export type FakeFathomApiOptions = {
  /** `fakeFathomSeed(now)` when absent. */
  readonly seed?: ReadonlyArray<FakeFathomMeeting>
  /** The instant the default seed is laid out around; `Date.now()` when absent. */
  readonly now?: number
  readonly accessToken?: string
  /** Meetings per page; 10 when absent. */
  readonly pageSize?: number
  /** Enforce Fathom's per-minute windows; off when absent. */
  readonly limits?: boolean
  /** The clock the windows run on; `Date.now` when absent. */
  readonly clock?: () => number
  /** Seconds a 429 asks the caller to wait; 60 when absent. */
  readonly retryAfterSeconds?: number
}

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const iso = (ms: number) => new Date(ms).toISOString()

/** Yesterday at `hour` UTC, counted from `now`. */
const yesterdayAt = (now: number, hour: number) => {
  const day = new Date(now - DAY)
  day.setUTCHours(hour, 0, 0, 0)
  return day.getTime()
}

const OWNER: FakeFathomMeeting['recordedBy'] = {
  name: 'Anish',
  email: FAKE_FATHOM_OWNER,
  team: FAKE_FATHOM_TEAM,
}

/** A meeting's timing from its scheduled start: recorded from 2 minutes in, processed 5 minutes after. */
const timed = (start: number, minutes: number) => ({
  scheduledStart: iso(start),
  scheduledEnd: iso(start + minutes * MINUTE),
  recordingStart: iso(start + 2 * MINUTE),
  recordingEnd: iso(start + minutes * MINUTE),
  createdAt: iso(start + (minutes + 5) * MINUTE),
})

/**
 * The demo member's recordings, laid out around `now`: last week's Ohmium
 * intro, yesterday's Flent first call and Acme board prep (both external),
 * and an internal 1:1.
 */
export const fakeFathomSeed = (now: number): Array<FakeFathomMeeting> => {
  const lastWeek = yesterdayAt(now - 6 * DAY, 9)
  return [
    {
      recordingId: 41001,
      title: 'Ohmium intro',
      ...timed(lastWeek, 30),
      invitees: [
        { name: 'Anish', email: FAKE_FATHOM_OWNER },
        { name: 'Priya Raman', email: 'priya@ohmium.example' },
      ],
      recordedBy: OWNER,
      transcriptLanguage: 'en',
      transcript: [
        {
          speaker: 'Priya Raman',
          email: 'priya@ohmium.example',
          text: 'We build electrolyser stacks.',
          timestamp: '00:00:05',
        },
      ],
      summary: '## Ohmium\n- Electrolyser stacks, 3 pilots',
      actionItems: [],
      highlights: [],
    },
    {
      recordingId: 41002,
      title: 'Flent — first call',
      meetingTitle: 'Flent <> Fund intro',
      ...timed(yesterdayAt(now, 10), 30),
      invitees: [
        { name: 'Anish', email: FAKE_FATHOM_OWNER },
        { name: 'Maya Rao', email: 'maya@flent.example' },
      ],
      recordedBy: OWNER,
      transcriptLanguage: 'en',
      transcript: [
        {
          speaker: 'Maya Rao',
          email: 'maya@flent.example',
          text: 'We are raising four million.',
          timestamp: '00:01:12',
        },
        {
          speaker: 'Anish',
          email: FAKE_FATHOM_OWNER,
          text: 'Send the data room.',
          timestamp: '00:02:40',
        },
      ],
      summary:
        '## Flent\n- Raising a $4M seed\n- 40% month-on-month growth\n- Send the data room by Friday',
      actionItems: [
        {
          description: 'Send the data room',
          timestamp: '00:02:40',
          assignee: { name: 'Maya Rao', email: 'maya@flent.example' },
        },
      ],
      highlights: [{ text: 'Raising four million', timestamp: '00:01:12' }],
      crmCompanies: ['Flent'],
    },
    {
      recordingId: 41003,
      title: 'Acme Robotics — board prep',
      ...timed(yesterdayAt(now, 15), 45),
      invitees: [
        { name: 'Anish', email: FAKE_FATHOM_OWNER },
        { name: 'Jane Founder', email: 'jane@acme-robotics.example' },
      ],
      recordedBy: OWNER,
      transcriptLanguage: 'en',
      transcript: [
        {
          speaker: 'Jane Founder',
          email: 'jane@acme-robotics.example',
          text: 'Runway is fine.',
          timestamp: '00:00:30',
        },
      ],
      summary: '## Acme\n- Runway to Q3\n- Hire a CFO',
      actionItems: [],
      highlights: [],
    },
    {
      recordingId: 41004,
      title: '1:1 with Sam',
      ...timed(yesterdayAt(now, 17), 25),
      invitees: [
        { name: 'Anish', email: FAKE_FATHOM_OWNER },
        { name: 'Sam', email: 'sam@fund.example' },
      ],
      recordedBy: OWNER,
      transcriptLanguage: 'en',
      transcript: [],
      summary: '## 1:1\n- Hiring plan',
      actionItems: [],
      highlights: [],
    },
  ]
}

const json = (
  status: number,
  body: JsonValue,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

const failure = (status: number, message: string, headers = {}) =>
  json(status, { error: message }, headers)

const PAGE = /^c(\d+)$/
const TRANSCRIPT = /^\/recordings\/(\d+)\/transcript$/

const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)

const transcriptOf = (meeting: FakeFathomMeeting): Array<JsonObject> =>
  meeting.transcript.map((t) => ({
    speaker: {
      display_name: t.speaker,
      matched_calendar_invitee_email: t.email ?? null,
    },
    text: t.text,
    timestamp: t.timestamp,
  }))

const personOf = (p: FakeFathomPerson | undefined): JsonValue =>
  p === undefined
    ? null
    : { name: p.name, email: p.email, email_domain: domainOf(p.email) }

type Includes = {
  readonly transcript: boolean
  readonly summary: boolean
  readonly actionItems: boolean
  readonly crmMatches: boolean
  readonly highlights: boolean
}

/** A meeting as `/meetings` returns it, with only the extras asked for. */
const listed = (meeting: FakeFathomMeeting, include: Includes): JsonObject => {
  const ownerDomain = domainOf(meeting.recordedBy.email)
  const invitees = meeting.invitees.map((i) => ({
    name: i.name,
    matched_speaker_display_name:
      meeting.transcript.find((t) => t.email === i.email)?.speaker ?? null,
    email: i.email,
    email_domain: domainOf(i.email),
    is_external: domainOf(i.email) !== ownerDomain,
  }))
  const external = invitees.some((i) => i.is_external)
  const share = `https://fathom.video/share/fake-${meeting.recordingId}`
  return {
    title: meeting.title,
    meeting_title: meeting.meetingTitle ?? meeting.title,
    recording_id: meeting.recordingId,
    meeting_type: external ? 'external' : 'internal',
    url: `https://fathom.video/calls/${meeting.recordingId}`,
    meeting_url: null,
    share_url: share,
    created_at: meeting.createdAt,
    scheduled_start_time: meeting.scheduledStart,
    scheduled_end_time: meeting.scheduledEnd,
    recording_start_time: meeting.recordingStart,
    recording_end_time: meeting.recordingEnd,
    calendar_invitees_domains_type: external
      ? 'one_or_more_external'
      : 'only_internal',
    shared_with: [],
    transcript_language: meeting.transcriptLanguage ?? 'en',
    calendar_invitees: invitees,
    recorded_by: {
      name: meeting.recordedBy.name,
      email: meeting.recordedBy.email,
      email_domain: ownerDomain,
      team: meeting.recordedBy.team,
    },
    ...(include.transcript ? { transcript: transcriptOf(meeting) } : {}),
    ...(include.summary
      ? {
          default_summary:
            meeting.summary === ''
              ? null
              : {
                  template_name: 'general',
                  markdown_formatted: meeting.summary,
                },
        }
      : {}),
    ...(include.actionItems
      ? {
          action_items: meeting.actionItems.map((a) => ({
            description: a.description,
            user_generated: false,
            completed: false,
            recording_timestamp: a.timestamp,
            recording_playback_url: `${share}?timestamp=${a.timestamp}`,
            assignee: personOf(a.assignee),
          })),
        }
      : {}),
    ...(include.highlights
      ? {
          highlights: meeting.highlights.map((h) => ({
            text: h.text,
            recording_timestamp: h.timestamp,
          })),
        }
      : {}),
    ...(include.crmMatches
      ? {
          crm_matches: {
            contacts: [],
            companies: (meeting.crmCompanies ?? []).map((name) => ({
              name,
              record_url: `https://crm.example/companies/${encodeURIComponent(name)}`,
            })),
            deals: [],
            error: null,
          },
        }
      : {}),
  }
}

const flag = (value: string | undefined) => value === 'true'

const list = (value: string | undefined): ReadonlyArray<string> =>
  value === undefined ? [] : value.split(',').filter((v) => v !== '')

/**
 * Standard-Webhooks headers for one delivery, as Fathom sends them:
 * HMAC-SHA256 of `${id}.${timestamp}.${body}` keyed with the base64 after
 * `whsec_`. For a test that plays Fathom's sender.
 */
export const signFathomDelivery = async (
  secret: string,
  delivery: {
    readonly id: string
    /** Epoch seconds. */
    readonly timestamp: number
    readonly body: string
  },
): Promise<{
  readonly 'webhook-id': string
  readonly 'webhook-timestamp': string
  readonly 'webhook-signature': string
}> => {
  const raw = atob(secret.replace(/^whsec_/, ''))
  const keyBytes = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signed = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(
        `${delivery.id}.${delivery.timestamp}.${delivery.body}`,
      ),
    ),
  )
  return {
    'webhook-id': delivery.id,
    'webhook-timestamp': String(delivery.timestamp),
    'webhook-signature': `v1,${btoa(String.fromCharCode(...signed))}`,
  }
}

export const makeFakeFathomApi = (
  options: FakeFathomApiOptions = {},
): FakeFathomApi => {
  const accessToken = options.accessToken ?? FAKE_FATHOM_KEY
  const pageSize = options.pageSize ?? 10
  const clock = options.clock ?? (() => Date.now())
  const retryAfter = String(options.retryAfterSeconds ?? 60)
  const meetings = new Map<number, FakeFathomMeeting>()
  const requests: Array<FathomApiRequest> = []
  const webhooks: Array<FakeFathomWebhook> = []
  /** Calls inside the window, each marked heavy when it carried a summary or transcript. */
  const calls: Array<{ readonly at: number; readonly heavy: boolean }> = []
  let revoked = false
  let limited = false

  for (const meeting of options.seed ??
    fakeFathomSeed(options.now ?? Date.now()))
    meetings.set(meeting.recordingId, meeting)

  const tooMany = () =>
    failure(429, 'Rate limit exceeded', { 'retry-after': retryAfter })

  /** Whether this call is over Fathom's window; counts it when not. */
  const overWindow = (heavy: boolean) => {
    if (options.limits !== true) return false
    const now = clock()
    while (calls.length > 0 && (calls.at(0)?.at ?? now) <= now - MINUTE)
      calls.shift()
    const heavyCalls = calls.filter((c) => c.heavy).length
    if (calls.length >= 60 || (heavy && heavyCalls >= 30)) return true
    calls.push({ at: now, heavy })
    return false
  }

  const listMeetings = (query: {
    readonly [name: string]: string | undefined
  }) => {
    const include: Includes = {
      transcript: flag(query.include_transcript),
      summary: flag(query.include_summary),
      actionItems: flag(query.include_action_items),
      crmMatches: flag(query.include_crm_matches),
      highlights: flag(query.include_highlights),
    }
    if (overWindow(include.transcript || include.summary)) return tooMany()
    const after =
      query.created_after === undefined ? null : Date.parse(query.created_after)
    const before =
      query.created_before === undefined
        ? null
        : Date.parse(query.created_before)
    if (
      (after !== null && Number.isNaN(after)) ||
      (before !== null && Number.isNaN(before))
    )
      return failure(400, 'created_after and created_before are ISO times.')
    const recordedBy = list(query['recorded_by[]'])
    const teams = list(query['teams[]'])
    const domains = list(query['calendar_invitees_domains[]'])
    const meetingType = query.meeting_type ?? 'all'
    const domainsType = query.calendar_invitees_domains_type ?? 'all'
    const items = [...meetings.values()]
      .map((source) => ({ source, m: listed(source, include) }))
      .filter(({ source, m }) => {
        const created = Date.parse(source.createdAt)
        if (after !== null && created <= after) return false
        if (before !== null && created >= before) return false
        if (
          recordedBy.length > 0 &&
          !recordedBy.includes(source.recordedBy.email)
        )
          return false
        if (
          teams.length > 0 &&
          (source.recordedBy.team === null ||
            !teams.includes(source.recordedBy.team))
        )
          return false
        if (meetingType !== 'all' && m.meeting_type !== meetingType)
          return false
        if (
          domainsType !== 'all' &&
          m.calendar_invitees_domains_type !== domainsType
        )
          return false
        if (
          domains.length > 0 &&
          !source.invitees.some((i) => domains.includes(domainOf(i.email)))
        )
          return false
        return true
      })
      // Newest first, as Fathom lists them.
      .sort((a, b) => b.source.createdAt.localeCompare(a.source.createdAt))
      .map(({ m }) => m)
    const offset =
      query.cursor === undefined
        ? 0
        : Number(PAGE.exec(query.cursor)?.[1] ?? Number.NaN)
    if (Number.isNaN(offset)) return failure(400, 'Bad cursor.')
    const more = offset + pageSize < items.length
    return json(200, {
      items: items.slice(offset, offset + pageSize),
      limit: pageSize,
      next_cursor: more ? `c${offset + pageSize}` : null,
    })
  }

  const registerWebhook = (body: string | Uint8Array | undefined) => {
    if (overWindow(false)) return tooMany()
    let parsed: unknown
    try {
      parsed =
        typeof body === 'string'
          ? JSON.parse(body)
          : body === undefined
            ? null
            : JSON.parse(new TextDecoder().decode(body))
    } catch {
      return failure(400, 'The body is not JSON.')
    }
    const fields = new Map<string, unknown>(
      typeof parsed === 'object' && parsed !== null
        ? Object.entries(parsed)
        : [],
    )
    const field = (name: string): unknown => fields.get(name)
    const destination = field('destination_url')
    const triggered = field('triggered_for')
    if (typeof destination !== 'string' || destination === '')
      return failure(400, 'destination_url is required.')
    const triggeredFor = Array.isArray(triggered)
      ? triggered.filter((t): t is string => typeof t === 'string')
      : []
    if (triggeredFor.length === 0)
      return failure(400, 'triggered_for is required.')
    const n = webhooks.length + 1
    const hook: FakeFathomWebhook = {
      id: `wh_fake_${n}`,
      destinationUrl: destination,
      triggeredFor,
      includeTranscript: field('include_transcript') === true,
      includeSummary: field('include_summary') === true,
      includeActionItems: field('include_action_items') === true,
      includeCrmMatches: field('include_crm_matches') === true,
      secret: `whsec_${btoa(`fake-fathom-webhook-secret-${n}`)}`,
    }
    webhooks.push(hook)
    return json(201, {
      id: hook.id,
      url: hook.destinationUrl,
      secret: hook.secret,
      created_at: iso(clock()),
      include_transcript: hook.includeTranscript,
      include_summary: hook.includeSummary,
      include_action_items: hook.includeActionItems,
      include_crm_matches: hook.includeCrmMatches,
      triggered_for: [...hook.triggeredFor],
    })
  }

  const fetch: FetchLike = (url, init) => {
    const parsed = new URL(url)
    const query: { [name: string]: string | undefined } = {}
    parsed.searchParams.forEach((value, name) => {
      const held = query[name]
      query[name] = held === undefined ? value : `${held},${value}`
    })
    const base = `${parsed.origin}${parsed.pathname}`
    const path = base.startsWith(FATHOM_API)
      ? base.slice(FATHOM_API.length)
      : parsed.pathname
    requests.push({ method: init.method, url, path, query })
    if (!base.startsWith(FATHOM_API))
      return Promise.resolve(failure(404, `${url} is not the Fathom API`))
    const key = Object.entries(init.headers).find(
      ([name]) => name.toLowerCase() === 'x-api-key',
    )?.[1]
    if (revoked || key !== accessToken)
      return Promise.resolve(failure(401, 'Invalid API key'))
    if (limited) return Promise.resolve(tooMany())
    if (path === '/meetings' && init.method === 'GET')
      return Promise.resolve(listMeetings(query))
    if (path === '/webhooks' && init.method === 'POST')
      return Promise.resolve(registerWebhook(init.body))
    const recording = TRANSCRIPT.exec(path)?.[1]
    if (recording !== undefined && init.method === 'GET') {
      if (overWindow(true)) return Promise.resolve(tooMany())
      const meeting = meetings.get(Number(recording))
      return Promise.resolve(
        meeting === undefined
          ? failure(404, `No recording ${recording}`)
          : json(200, { transcript: transcriptOf(meeting) }),
      )
    }
    return Promise.resolve(failure(404, `${init.method} ${path} is not served`))
  }

  return {
    fetch,
    requests,
    accessToken,
    meetings: () => [...meetings.values()],
    webhooks: () => [...webhooks],
    put: (meeting) => {
      meetings.set(meeting.recordingId, meeting)
    },
    remove: (recordingId) => {
      meetings.delete(recordingId)
    },
    rateLimit: (on) => {
      limited = on
    },
    clearRequests: () => {
      requests.length = 0
    },
    revoke: () => {
      revoked = true
    },
  }
}
