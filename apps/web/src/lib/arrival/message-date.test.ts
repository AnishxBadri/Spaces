import { simpleParser } from 'mailparser'
import { describe, expect, it } from 'vitest'
import { arrivalFromSource } from './message'
import type { ArrivalOptions } from './message'

/**
 * A message's date is its Date header when that header reads as an instant,
 * else the next fallback. mailparser swaps an unreadable Date for the moment
 * of parsing, so every date here is a fixed past instant: one within a
 * minute of the test's start can only be that substitute.
 */

const STARTED = Date.now()
const RECEIVED = new Date('2026-03-04T05:06:07.000Z')
const OPTS: ArrivalOptions = {
  mailboxAddress: 'inbox@pinecrest.example',
  receivedAt: RECEIVED,
}

/** A plain message; `date` null leaves the Date header out. */
function mail(date: string | null, id = 'date-case@pinecrest.example'): string {
  return [
    'From: Odile Varga <odile@larchmont.example>',
    'To: Teo Brandt <teo@pinecrest.example>',
    'Subject: Quarterly numbers',
    ...(date === null ? [] : [`Date:${date === '' ? '' : ` ${date}`}`]),
    `Message-ID: <${id}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    'Numbers attached.',
    '',
  ].join('\n')
}

/** A true forward: no References, the original printed in the body. */
function forward(wrapperDate: string, blockDate: string | null): string {
  return [
    'From: Teo Brandt <teo@pinecrest.example>',
    'To: inbox@pinecrest.example',
    'Subject: Fwd: Quarterly numbers',
    `Date: ${wrapperDate}`,
    'Message-ID: <wrapper-case@pinecrest.example>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    'For the file.',
    '',
    '---------- Forwarded message ---------',
    'From: Odile Varga <odile@larchmont.example>',
    ...(blockDate === null ? [] : [`Date: ${blockDate}`]),
    'Subject: Quarterly numbers',
    'To: Teo Brandt <teo@pinecrest.example>',
    '',
    '',
    'Numbers attached.',
    '',
  ].join('\n')
}

async function occurredAt(source: string): Promise<Date> {
  const arrival = await arrivalFromSource(source, OPTS)
  if (arrival.kind !== 'message') throw new Error(`refused: ${arrival.kind}`)
  return arrival.message.occurredAt
}

const nearStart = (d: Date) => Math.abs(d.getTime() - STARTED) < 60_000

/** Header values `new Date` reads, as mail clients write them. */
const VALID = [
  'Mon, 21 Sep 2026 10:04:00 +0000',
  'Mon, 21 Sep 2026 12:04:00 +0200',
  'Mon, 21 Sep 2026 10:04:00 GMT',
  'Mon, 21 Sep 2026 06:04:00 EDT',
  'Mon, 21 Sep 2026 10:04:00 +0000 (UTC)',
  'Mon, 21 Sep 2026 10:04 +0000',
  '21 Sep 2026 10:04:00 -0700',
]

/** Header values that are no instant. */
const INVALID = [
  'garbage',
  'Mon, 21 Sep 275760 10:04:00 +0000',
  'tomorrow-ish',
  '32 Foo 2026 99:99:99',
]

describe('a message date mailparser cannot read', () => {
  it('replaces it with the moment of parsing in this mailparser', async () => {
    const parsed = await simpleParser(mail('garbage'))
    expect(parsed.date).toBeInstanceOf(Date)
    expect(nearStart(parsed.date ?? RECEIVED)).toBe(true)
  })

  it.each([
    ['garbage', 'garbage'],
    ['empty', ''],
    ['absent', null],
  ])('falls back to receivedAt when the Date header is %s', async (_, date) => {
    expect(await occurredAt(mail(date))).toEqual(RECEIVED)
  })

  it('gives the same bytes the same date on every parse', async () => {
    const source = mail('garbage')
    const first = await occurredAt(source)
    const second = await occurredAt(source)
    expect(second.getTime()).toBe(first.getTime())
  })
})

describe('a message with two Date headers', () => {
  it('is read on the last, as mailparser reads it', async () => {
    const twice = (first: string, last: string) =>
      mail(first).replace(`Date: ${first}`, `Date: ${first}\nDate: ${last}`)
    const valid = 'Mon, 21 Sep 2026 10:04:00 +0000'
    expect((await occurredAt(twice('garbage', valid))).toISOString()).toBe(
      '2026-09-21T10:04:00.000Z',
    )
    expect(await occurredAt(twice(valid, 'garbage'))).toEqual(RECEIVED)
  })
})

describe('a message date mailparser reads', () => {
  it.each(VALID)('keeps mailparser’s instant for %s', async (date) => {
    const source = mail(date)
    const parsed = await simpleParser(source)
    const at = await occurredAt(source)
    expect(at.getTime()).toBe(parsed.date?.getTime())
    expect(at.getTime()).toBe(new Date(date).getTime())
  })
})

describe('a true forward', () => {
  it('takes the block’s readable date over the wrapper’s', async () => {
    const at = await occurredAt(
      forward('garbage', 'Mon, 21 Sep 2026 10:04:00 +0000'),
    )
    expect(at.toISOString()).toBe('2026-09-21T10:04:00.000Z')
  })

  it('falls back to receivedAt when the block has no date and the wrapper’s is unreadable', async () => {
    expect(await occurredAt(forward('garbage', null))).toEqual(RECEIVED)
  })

  it('takes the wrapper’s readable date when the block has none', async () => {
    const at = await occurredAt(
      forward('Tue, 22 Sep 2026 09:00:00 +0000', null),
    )
    expect(at.toISOString()).toBe('2026-09-22T09:00:00.000Z')
  })
})

describe('occurredAt over a table of header values', () => {
  it('is the header’s instant or receivedAt, never the moment of parsing', async () => {
    for (const date of [...VALID, ...INVALID, '', null]) {
      const at = await occurredAt(mail(date))
      const instant = date === null ? Number.NaN : new Date(date).getTime()
      const expected = Number.isNaN(instant) ? RECEIVED.getTime() : instant
      expect(at.getTime(), String(date)).toBe(expected)
      expect(nearStart(at), String(date)).toBe(false)
    }
  })
})
