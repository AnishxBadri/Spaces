import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  FAKE_FATHOM_KEY,
  FATHOM_API,
  makeFakeFathomApi,
  makeWorldFeed,
  signFathomDelivery,
} from './index.ts'
import type { FakeFathomApi } from './index.ts'

/**
 * The fake Fathom as a recorder's HTTP code meets it: the key, paging, the
 * date and invitee filters, each include flag, the rate limits and the
 * webhook secret.
 */
const NOW = Date.parse('2026-10-10T12:00:00.000Z')

const get = async (
  api: FakeFathomApi,
  path: string,
  key: string = FAKE_FATHOM_KEY,
) => {
  const response = await api.fetch(`${FATHOM_API}${path}`, {
    method: 'GET',
    headers: { 'X-Api-Key': key, accept: 'application/json' },
  })
  const body: unknown = await response.json()
  return { status: response.status, headers: response.headers, body }
}

/** A page's items and next cursor, read without a cast. */
const pageOf = (body: unknown) => {
  const record = new Map<string, unknown>(
    typeof body === 'object' && body !== null ? Object.entries(body) : [],
  )
  const items = record.get('items')
  return {
    items: Array.isArray(items)
      ? items.map(
          (i: unknown) =>
            new Map<string, unknown>(
              typeof i === 'object' && i !== null ? Object.entries(i) : [],
            ),
        )
      : [],
    next: record.get('next_cursor'),
    limit: record.get('limit'),
  }
}

describe('the key', () => {
  it('is the one accepted; any other, or a revoked one, is a 401', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    expect((await get(api, '/meetings')).status).toBe(200)
    expect((await get(api, '/meetings', 'fth_other')).status).toBe(401)
    api.revoke()
    expect((await get(api, '/meetings')).status).toBe(401)
    expect(api.requests).toHaveLength(3)
  })

  it('goes in X-Api-Key, never a bearer header', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const response = await api.fetch(`${FATHOM_API}/meetings`, {
      method: 'GET',
      headers: { authorization: `Bearer ${FAKE_FATHOM_KEY}` },
    })
    expect(response.status).toBe(401)
  })
})

describe('GET /meetings', () => {
  it('lists newest first, page by page on next_cursor', async () => {
    const api = makeFakeFathomApi({ now: NOW, pageSize: 3 })
    const first = pageOf((await get(api, '/meetings')).body)
    expect(first.limit).toBe(3)
    expect(first.items.map((i) => i.get('recording_id'))).toEqual([
      41004, 41003, 41002,
    ])
    expect(first.next).toBe('c3')
    const second = pageOf((await get(api, '/meetings?cursor=c3')).body)
    expect(second.items.map((i) => i.get('recording_id'))).toEqual([41001])
    expect(second.next).toBeNull()
    expect(api.requests.at(1)?.query.cursor).toBe('c3')
  })

  it('keeps only meetings created inside created_after and created_before', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const after = new Date(NOW - 2 * 86_400_000).toISOString()
    const before = new Date(Date.parse('2026-10-09T15:00:00.000Z'))
    const page = pageOf(
      (
        await get(
          api,
          `/meetings?created_after=${after}&created_before=${before.toISOString()}`,
        )
      ).body,
    )
    expect(page.items.map((i) => i.get('recording_id'))).toEqual([41002])
  })

  it('filters by invitee domain, meeting type, recorder and team', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const ids = async (query: string) =>
      pageOf((await get(api, `/meetings?${query}`)).body).items.map((i) =>
        i.get('recording_id'),
      )
    expect(await ids('calendar_invitees_domains[]=flent.example')).toEqual([
      41002,
    ])
    expect(await ids('meeting_type=internal')).toEqual([41004])
    expect(
      await ids('calendar_invitees_domains_type=one_or_more_external'),
    ).toEqual([41003, 41002, 41001])
    expect(await ids('recorded_by[]=someone@else.example')).toEqual([])
    expect(await ids('teams[]=Investing&teams[]=Ops')).toHaveLength(4)
  })

  it('sends each extra only when asked', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const bare = pageOf((await get(api, '/meetings')).body).items.at(0)
    for (const field of [
      'transcript',
      'default_summary',
      'action_items',
      'highlights',
      'crm_matches',
    ])
      expect(bare?.has(field), field).toBe(false)
    expect(bare?.get('calendar_invitees')).toBeDefined()
    expect(bare?.get('share_url')).toBe('https://fathom.video/share/fake-41004')

    const full = pageOf(
      (
        await get(
          api,
          '/meetings?include_transcript=true&include_summary=true&include_action_items=true&include_highlights=true&include_crm_matches=true',
        )
      ).body,
    ).items.find((i) => i.get('recording_id') === 41002)
    expect(full?.get('default_summary')).toEqual({
      template_name: 'general',
      markdown_formatted: expect.stringContaining('$4M seed'),
    })
    expect(full?.get('transcript')).toEqual([
      {
        speaker: {
          display_name: 'Maya Rao',
          matched_calendar_invitee_email: 'maya@flent.example',
        },
        text: 'We are raising four million.',
        timestamp: '00:01:12',
      },
      expect.objectContaining({ text: 'Send the data room.' }),
    ])
    expect(full?.get('calendar_invitees')).toEqual([
      expect.objectContaining({
        email: 'anish@fund.example',
        is_external: false,
      }),
      expect.objectContaining({
        email: 'maya@flent.example',
        email_domain: 'flent.example',
        is_external: true,
        matched_speaker_display_name: 'Maya Rao',
      }),
    ])
    expect(full?.has('action_items')).toBe(true)
    expect(full?.has('highlights')).toBe(true)
    expect(full?.get('crm_matches')).toMatchObject({
      companies: [{ name: 'Flent' }],
    })
  })

  it('follows put and remove', async () => {
    const api = makeFakeFathomApi({ now: NOW, seed: [] })
    const first = makeFakeFathomApi({ now: NOW }).meetings().at(0)
    if (first === undefined) throw new Error('no seed')
    api.put(first)
    expect(pageOf((await get(api, '/meetings')).body).items).toHaveLength(1)
    api.remove(first.recordingId)
    expect(pageOf((await get(api, '/meetings')).body).items).toHaveLength(0)
  })
})

describe('GET /recordings/{id}/transcript', () => {
  it("answers one recording's transcript, and 404 for an unknown one", async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const hit = await get(api, '/recordings/41003/transcript')
    expect(hit.body).toEqual({
      transcript: [
        {
          speaker: {
            display_name: 'Jane Founder',
            matched_calendar_invitee_email: 'jane@acme-robotics.example',
          },
          text: 'Runway is fine.',
          timestamp: '00:00:30',
        },
      ],
    })
    expect((await get(api, '/recordings/1/transcript')).status).toBe(404)
  })
})

describe('the rate limit', () => {
  it('answers 429 with Retry-After while toggled on', async () => {
    const api = makeFakeFathomApi({ now: NOW, retryAfterSeconds: 7 })
    api.rateLimit(true)
    const limited = await get(api, '/meetings')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('7')
    api.rateLimit(false)
    expect((await get(api, '/meetings')).status).toBe(200)
  })

  it("enforces Fathom's windows: 30 a minute with the summary, 60 without", async () => {
    let now = NOW
    const api = makeFakeFathomApi({ now: NOW, limits: true, clock: () => now })
    for (let i = 0; i < 30; i++)
      expect((await get(api, '/meetings?include_summary=true')).status).toBe(
        200,
      )
    expect((await get(api, '/meetings?include_summary=true')).status).toBe(429)
    for (let i = 0; i < 30; i++)
      expect((await get(api, '/meetings')).status).toBe(200)
    expect((await get(api, '/meetings')).status).toBe(429)
    now += 60_001
    expect((await get(api, '/meetings?include_transcript=true')).status).toBe(
      200,
    )
  })
})

describe('POST /webhooks', () => {
  it('answers a whsec_ secret, and a delivery signed with it verifies', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const response = await api.fetch(`${FATHOM_API}/webhooks`, {
      method: 'POST',
      headers: { 'x-api-key': FAKE_FATHOM_KEY },
      body: JSON.stringify({
        destination_url: 'https://spaces.fund.example/api/ingress/abc',
        triggered_for: ['my_recordings'],
        include_summary: true,
      }),
    })
    expect(response.status).toBe(201)
    const hook = api.webhooks().at(0)
    expect(hook).toMatchObject({
      triggeredFor: ['my_recordings'],
      includeSummary: true,
      includeTranscript: false,
    })
    const secret = hook?.secret ?? ''
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/=]+$/)

    const body = '{"recording_id":41002}'
    const headers = await signFathomDelivery(secret, {
      id: 'msg_1',
      timestamp: 1_791_000_000,
      body,
    })
    const expected = createHmac(
      'sha256',
      Buffer.from(secret.slice('whsec_'.length), 'base64'),
    )
      .update(`msg_1.1791000000.${body}`)
      .digest('base64')
    expect(headers).toEqual({
      'webhook-id': 'msg_1',
      'webhook-timestamp': '1791000000',
      'webhook-signature': `v1,${expected}`,
    })
  })

  it('refuses a registration with no destination', async () => {
    const api = makeFakeFathomApi({ now: NOW })
    const response = await api.fetch(`${FATHOM_API}/webhooks`, {
      method: 'POST',
      headers: { 'x-api-key': FAKE_FATHOM_KEY },
      body: JSON.stringify({ triggered_for: ['my_recordings'] }),
    })
    expect(response.status).toBe(400)
    expect(api.webhooks()).toEqual([])
  })
})

describe('a world file', () => {
  it('puts a meeting in the fake Fathom, and takes it out once that line is due', () => {
    const api = makeFakeFathomApi({ now: NOW, seed: [] })
    const meeting = makeFakeFathomApi({ now: NOW }).meetings().at(0)
    if (meeting === undefined) throw new Error('no seed')
    const lines = [
      JSON.stringify({ provider: 'fathom', op: 'put', meeting }),
      JSON.stringify({
        at: '2026-10-10T13:00:00.000Z',
        provider: 'fathom',
        op: 'remove',
        recordingId: meeting.recordingId,
      }),
    ].join('\n')
    let now = NOW
    const feed = makeWorldFeed(
      { version: () => 'v1', text: () => lines },
      { now: () => now },
    )
    expect(feed.catchUp('fathom', { fathom: api })).toBe(1)
    expect(api.meetings()).toHaveLength(1)
    now = Date.parse('2026-10-10T13:00:00.000Z')
    expect(feed.catchUp('fathom', { fathom: api })).toBe(1)
    expect(api.meetings()).toEqual([])
  })
})
