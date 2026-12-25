import { Cause, Effect, Exit, Layer } from 'effect'
import type { JsonObject } from '@spaces/sdk'
import {
  ContentTest,
  HttpFetchTest,
  LogTest,
  SecretsTest,
  makeFakeFathomApi,
} from '@spaces/sdk/testing'
import type { FakeFathomApi } from '@spaces/sdk/testing'
import { describe, expect, it } from 'vitest'
import plugin from './index.ts'

/**
 * The sync job against the in-repo fake of Fathom's API: no network, no
 * database. The fake member's four recordings are laid out around `NOW`.
 */
const NOW = Date.parse('2026-10-10T12:00:00.000Z')

const harness = (
  api: FakeFathomApi = makeFakeFathomApi({ now: NOW, pageSize: 3 }),
) => {
  const content = ContentTest()
  const log = LogTest()
  const layer = Layer.mergeAll(
    HttpFetchTest(api.fetch).layer,
    SecretsTest({ accessToken: api.accessToken }).layer,
    content.layer,
    log.layer,
  )
  const run = (cursor: string | null, settings: JsonObject = {}) =>
    Effect.runPromiseExit(
      plugin.jobs
        .sync({ cursor, connection: { settings } })
        .pipe(Effect.provide(layer)),
    )
  const ok = async (cursor: string | null, settings?: JsonObject) => {
    const exit = await run(cursor, settings)
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    return exit.value.nextCursor
  }
  /** What the job handed over, from call `from` on. */
  const handed = (from = 0) => content.calls.slice(from).map((c) => c.input)
  return { api, content, log, run, ok, handed }
}

/** The note handed over for one recording. */
const byId = (notes: ReadonlyArray<unknown>, id: string): unknown =>
  notes.find(
    (n) =>
      typeof n === 'object' &&
      n !== null &&
      'providerNoteId' in n &&
      n.providerNoteId === id,
  )

describe("a member's first run", () => {
  it('hands over every recording with somebody from outside, page by page, keyed on recording_id', async () => {
    const h = harness(makeFakeFathomApi({ now: NOW, pageSize: 2 }))
    const cursor = await h.ok(null)
    expect(h.handed()).toMatchSnapshot()
    expect(h.api.requests.map((r) => r.query.cursor ?? null)).toEqual([
      null,
      'c2',
    ])
    expect(h.api.requests.at(0)?.query).toEqual({
      include_summary: 'true',
      calendar_invitees_domains_type: 'one_or_more_external',
    })
    expect(JSON.parse(cursor ?? '{}')).toEqual({
      after: '2026-10-09T15:50:00.000Z',
    })
  })

  it('takes times from the recording, attendees from the invitees, the summary and the share link', async () => {
    const h = harness()
    await h.ok(null)
    const flent = byId(h.handed(), '41002')
    expect(flent).toMatchObject({
      providerNoteId: '41002',
      title: 'Flent — first call',
      startedAt: '2026-10-09T10:02:00.000Z',
      endedAt: '2026-10-09T10:30:00.000Z',
      attendees: [
        { email: 'anish@fund.example', name: 'Anish' },
        { email: 'maya@flent.example', name: 'Maya Rao' },
      ],
      summary: expect.stringContaining('Raising a $4M seed'),
      webUrl: 'https://fathom.video/share/fake-41002',
      recordingUrl: 'https://fathom.video/calls/41002',
    })
    expect(flent).not.toHaveProperty('calendarEventId')
    expect(flent).not.toHaveProperty('transcript')
  })
})

describe('the next run', () => {
  it('asks only for meetings created after the cursor, and hands nothing twice', async () => {
    const h = harness()
    const cursor = await h.ok(null)
    const from = h.content.calls.length
    h.api.clearRequests()
    expect(await h.ok(cursor)).toBe(cursor)
    expect(h.handed(from)).toEqual([])
    expect(h.api.requests.at(0)?.query.created_after).toBe(
      '2026-10-09T15:50:00.000Z',
    )
  })

  it('picks up a meeting recorded since', async () => {
    const h = harness()
    const cursor = await h.ok(null)
    const from = h.content.calls.length
    const template = makeFakeFathomApi({ now: NOW }).meetings().at(0)
    if (template === undefined) throw new Error('no seed')
    h.api.put({
      ...template,
      recordingId: 41099,
      title: 'Ohmium follow-up',
      createdAt: '2026-10-10T11:40:00.000Z',
      recordingStart: '2026-10-10T11:02:00.000Z',
      recordingEnd: '2026-10-10T11:30:00.000Z',
    })
    const next = await h.ok(cursor)
    expect(h.handed(from)).toMatchObject([
      { _tag: 'recorded-note', providerNoteId: '41099' },
    ])
    expect(JSON.parse(next ?? '{}')).toEqual({
      after: '2026-10-10T11:40:00.000Z',
    })
  })
})

describe('a meeting among the team alone', () => {
  it('is never handed over: Fathom is asked for outside meetings only', async () => {
    const h = harness()
    const cursor = await h.ok(null)
    const from = h.content.calls.length
    const template = makeFakeFathomApi({ now: NOW }).meetings().at(0)
    if (template === undefined) throw new Error('no seed')
    h.api.put({
      ...template,
      recordingId: 41077,
      title: 'Partners weekly',
      createdAt: '2026-10-10T11:40:00.000Z',
      recordingStart: '2026-10-10T11:02:00.000Z',
      recordingEnd: '2026-10-10T11:30:00.000Z',
      invitees: [
        { name: 'Anish', email: 'anish@fund.example' },
        { name: 'Priya', email: 'priya@fund.example' },
      ],
    })
    await h.ok(cursor)
    expect(h.handed(from)).toEqual([])
  })
})

describe('the transcript', () => {
  it('is neither asked for nor handed over until the member opts in', async () => {
    const h = harness()
    await h.ok(null, { transcript: false })
    expect(
      h.api.requests.every((r) => r.query.include_transcript === undefined),
    ).toBe(true)
    for (const note of h.handed()) expect(note).not.toHaveProperty('transcript')
  })

  it('is asked for once opted in, and never goes into the receipt', async () => {
    const h = harness()
    await h.ok(null, { transcript: true })
    expect(h.api.requests.at(0)?.query.include_transcript).toBe('true')
    const flent = byId(h.handed(), '41002')
    expect(flent).toMatchObject({
      transcript:
        'Maya Rao: We are raising four million.\nAnish: Send the data room.',
    })
    const raw =
      typeof flent === 'object' && flent !== null && 'raw' in flent
        ? flent.raw
        : null
    expect(raw).not.toBeNull()
    expect(JSON.stringify(raw)).not.toMatch(/four million/)
  })
})

describe('Fathom refusing', () => {
  it('a revoked key is ConnectionRefused, which marks only this member', async () => {
    const h = harness()
    h.api.revoke()
    const exit = await h.run(null)
    expect(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : null,
    ).toMatchObject({ _tag: 'ConnectionRefused' })
  })

  it("a 429 is JobRateLimited for Fathom's Retry-After", async () => {
    const h = harness(
      makeFakeFathomApi({ now: NOW, pageSize: 3, retryAfterSeconds: 42 }),
    )
    h.api.rateLimit(true)
    const exit = await h.run(null)
    expect(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : null,
    ).toMatchObject({ _tag: 'JobRateLimited', retryAfterMs: 42_000 })
  })

  it('a run with no connection is refused: Fathom is per member', async () => {
    const h = harness()
    const exit = await Effect.runPromiseExit(
      plugin.jobs
        .sync({ cursor: null })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              HttpFetchTest(h.api.fetch).layer,
              SecretsTest({ accessToken: h.api.accessToken }).layer,
              h.content.layer,
              h.log.layer,
            ),
          ),
        ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(h.api.requests).toEqual([])
  })
})
