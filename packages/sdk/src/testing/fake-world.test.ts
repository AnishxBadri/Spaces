import { describe, expect, it } from 'vitest'
import { makeWorldFeed } from './index.ts'

/**
 * The world file's request-time answers: what a keyed provider says and what
 * the simulated web serves, each read from the newest line that is due.
 */
const feedOf = (
  lines: ReadonlyArray<Record<string, unknown>>,
  now: () => number,
) =>
  makeWorldFeed(
    {
      version: () => String(lines.length),
      text: () => lines.map((line) => JSON.stringify(line)).join('\n'),
    },
    { now },
  )

const NOON = Date.parse('2026-10-10T12:00:00.000Z')

describe('the simulated web', () => {
  const page = (body: string, at?: string) => ({
    provider: 'web',
    op: 'page',
    url: 'https://news.example/feed.xml?a=1&b=2',
    body,
    ...(at === undefined ? {} : { at }),
  })

  it('serves the newest page that is due, whatever order its query is in', () => {
    let now = NOON
    const feed = feedOf(
      [page('first'), page('second', '2026-10-10T13:00:00.000Z')],
      () => now,
    )
    expect(feed.webPage('https://news.example/feed.xml?b=2&a=1')?.body).toBe(
      'first',
    )
    now = Date.parse('2026-10-10T13:00:00.000Z')
    expect(feed.webPage('https://news.example/feed.xml?a=1&b=2')?.body).toBe(
      'second',
    )
  })

  it('has no page at an address the world never named', () => {
    const feed = feedOf([page('first')], () => NOON)
    expect(feed.webPage('https://news.example/other')).toBeNull()
  })

  it('answers html with a 200 unless the line says otherwise', () => {
    const feed = feedOf(
      [
        page('first'),
        {
          provider: 'web',
          op: 'page',
          url: 'https://old.example/',
          status: 301,
          headers: { location: 'https://new.example/' },
          body: '',
        },
      ],
      () => NOON,
    )
    expect(feed.webPage('https://news.example/feed.xml?a=1&b=2')).toMatchObject(
      { status: 200, contentType: 'text/html; charset=utf-8' },
    )
    expect(feed.webPage('https://old.example/')).toMatchObject({
      status: 301,
      headers: { location: 'https://new.example/' },
    })
  })
})

describe('a keyed provider answered from the world', () => {
  const answer = (name: string, at?: string) => ({
    provider: 'http',
    op: 'answer',
    plugin: 'apollo',
    method: 'GET',
    url: 'https://api.apollo.example/v1/org?domain=tide.example',
    json: { name },
    ...(at === undefined ? {} : { at }),
  })
  const request = {
    method: 'GET',
    url: 'https://api.apollo.example/v1/org?domain=tide.example',
  }

  it('gives the newest due line for the plugin and no other', () => {
    let now = NOON
    const feed = feedOf(
      [answer('Tide'), answer('Tidewater', '2026-10-11T00:00:00.000Z')],
      () => now,
    )
    expect(feed.httpAnswer('apollo', request)?.body).toBe('{"name":"Tide"}')
    expect(feed.httpAnswer('exa', request)).toBeNull()
    now = Date.parse('2026-10-12T00:00:00.000Z')
    expect(feed.httpAnswer('apollo', request)?.body).toBe(
      '{"name":"Tidewater"}',
    )
  })
})
