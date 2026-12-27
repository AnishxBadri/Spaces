import { describe, expect, it } from 'vitest'
import { MAILBOX, bcc, gmailForward } from './fixtures'
import { arrivalFromSource } from './message'
import type { Arrival, ArrivalMessage } from './message'

/**
 * Every string of an arriving email is sender-controlled and lands in a
 * Postgres `text` or `jsonb` column, which refuses U+0000 and lone
 * surrogates. The walker visits every string in the message — not a list of
 * fields — so a field added later is held to the same rule. Only the stored
 * MIME and attachment contents are bytes, and a Buffer is not walked.
 */

const opts = {
  mailboxAddress: MAILBOX,
  receivedAt: new Date('2026-09-27T00:00:00Z'),
}

function message(a: Arrival): ArrivalMessage {
  if (a.kind !== 'message') throw new Error(`refused: ${a.refusal.detail}`)
  return a.message
}

/** Checked without the code under test: `encodeURIComponent` throws on a lone surrogate. */
const isWellFormed = (s: string): boolean => {
  try {
    encodeURIComponent(s)
    return true
  } catch {
    return false
  }
}

/** The path of every string Postgres would refuse, anywhere in `value`. */
function unstorable(value: unknown, path = 'message'): Array<string> {
  if (typeof value === 'string')
    return value.includes('\u0000') || !isWellFormed(value) ? [path] : []
  if (Buffer.isBuffer(value) || value instanceof Date) return []
  if (Array.isArray(value))
    return value.flatMap((v, i) => unstorable(v, `${path}[${String(i)}]`))
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).flatMap(([k, v]) =>
      unstorable(v, `${path}.${k}`),
    )
  return []
}

/** One attachment part, so the walk reaches `attachments.file[].filename`. */
const withAttachment = (parts: {
  subject: string
  from: string
  body: string
  filename: string
}): string =>
  [
    `From: ${parts.from}`,
    `To: Anish <anish@fund.example>, =?utf-8?Q?R=00aj?= <raj@acme.io>`,
    `Cc: =?utf-8?Q?Pr=00ia?= <pria@acme.io>`,
    `Bcc: =?utf-8?Q?B=00en?= <ben@acme.io>`,
    `Subject: ${parts.subject}`,
    'Date: Mon, 21 Sep 2026 10:04:00 +0000',
    'Message-ID: <seed-nul@acme.io>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    parts.body,
    '--b1',
    'Content-Type: application/pdf',
    `Content-Disposition: attachment; filename="${parts.filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 deck').toString('base64'),
    '--b1--',
    '',
  ].join('\n')

describe('an arriving email carries nothing Postgres refuses', () => {
  it('drops U+0000 from the subject, body, every address name and the attachment filename', async () => {
    const m = message(
      await arrivalFromSource(
        withAttachment({
          subject: '=?utf-8?Q?Hi=00there?=',
          from: '=?utf-8?Q?Ja=00ne?= <jane@acme.io>',
          body: 'Hi\u0000 Anish, the deck.',
          filename: '=?utf-8?Q?de=00ck.pdf?=',
        }),
        opts,
      ),
    )
    expect(unstorable(m)).toEqual([])
    expect(m.subject).toBe('Hithere')
    expect(m.from).toEqual({ email: 'jane@acme.io', name: 'Jane' })
    expect(m.body).toBe('Hi Anish, the deck.')
    expect(m.attachments.file.map((f) => f.filename)).toEqual(['deck.pdf'])
  })

  it('drops a lone surrogate a UTF-16 encoded-word decodes to', async () => {
    const m = message(
      await arrivalFromSource(
        bcc({
          messageId: 'lone@acme.io',
          from: '=?utf-16be?B?2D0=?= <jane@acme.io>',
          to: 'Anish <anish@fund.example>',
          subject: 'Seed =?utf-16be?B?2D0=?=round',
        }),
        opts,
      ),
    )
    expect(unstorable(m)).toEqual([])
    expect(m.subject).toBe('Seed round')
  })

  it('cleans a true forward: the original’s block, the forwarder and the derived id', async () => {
    const raw = gmailForward('press-nul@mail.gmail.com')
      .replace('From: Anish Badri', 'From: =?utf-8?Q?Anish=00_Badri?=')
      .replace('From: Jane Founder', 'From: Jane\u0000 Founder')
      .replace('Subject: Seed round\nTo:', 'Subject: Seed\u0000 round\nTo:')
      .replace('We are raising', 'We are\u0000 raising')
    const m = message(await arrivalFromSource(raw, opts))
    expect(m.forwarded).toBe(true)
    expect(unstorable(m)).toEqual([])
    expect(m.subject).toBe('Seed round')
    expect(m.from?.name).toBe('Jane Founder')
  })

  it('leaves a message with nothing to clean exactly as parsed', async () => {
    // The derived id as it was minted before any cleaning existed: a changed
    // hash input would re-key every forward already filed.
    const id = 'fwd-6ae1babdccc572852abae15e90aa925e1a0735a4@forwarded.invalid'
    const clean = message(await arrivalFromSource(gmailForward(), opts))
    expect(clean).toMatchObject({
      messageId: id,
      threadId: id,
      subject: 'Seed round',
      from: { email: 'jane@acme.io', name: 'Jane Founder' },
      forwarder: { email: 'anish@fund.example', name: 'Anish Badri' },
    })
    expect(clean.body).toMatch(
      /^Worth a look\.\n\n-{10} Forwarded message -{9}\n[^]*We are raising \$3M\.$/,
    )
  })
})

/** Where a bad character can go, and how the header or body carries it. */
const SPOTS = ['subject', 'body', 'from-name'] as const
type Spot = (typeof SPOTS)[number]
const BADS = ['nul', 'lone-high'] as const
type Bad = (typeof BADS)[number]

/**
 * A text/plain body is decoded through its charset, which turns a lone
 * surrogate's bytes into U+FFFD, so the body can only carry a NUL. A header
 * encoded-word in UTF-16 does carry a lone high surrogate through mailparser.
 */
const carries = (spot: Spot, bad: Bad): boolean =>
  !(spot === 'body' && bad === 'lone-high')

const headerWord = (bad: Bad): string =>
  bad === 'nul' ? '=?utf-8?Q?x=00y?=' : '=?utf-16be?B?2D0=?='

function rawWith(spots: ReadonlyArray<readonly [Spot, Bad]>): string {
  const at = (spot: Spot) => spots.filter(([s]) => s === spot)
  const subject = ['Seed', ...at('subject').map(([, b]) => headerWord(b))]
  const name = ['Jane', ...at('from-name').map(([, b]) => headerWord(b))]
  const body = ['Hi', ...at('body').map(() => '\u0000')]
  return bcc({
    messageId: 'prop@acme.io',
    from: `${name.join(' ')} <jane@acme.io>`,
    to: 'Anish <anish@fund.example>',
    subject: subject.join(' '),
    body: body.join(' there '),
  })
}

/** Every multiset of up to `max` bad spots, each spot able to carry its bad. */
function arrangements(max: number): Array<Array<readonly [Spot, Bad]>> {
  const cells = SPOTS.flatMap((s) =>
    BADS.filter((b) => carries(s, b)).map((b) => [s, b] as const),
  )
  const out: Array<Array<readonly [Spot, Bad]>> = [[]]
  const grow = (from: number, acc: Array<readonly [Spot, Bad]>) => {
    if (acc.length === max) return
    for (let i = from; i < cells.length; i++) {
      const next = [...acc, cells[i]]
      out.push(next)
      grow(i, next)
    }
  }
  grow(0, [])
  return out
}

describe('every arrangement of up to three bad spots', () => {
  it('leaves nothing unstorable, and parsing twice gives the same message', async () => {
    const all = arrangements(3)
    // 5 cells: 1 + 5 + 15 + 35 multisets of size 0..3.
    expect(all).toHaveLength(56)
    for (const spots of all) {
      const raw = rawWith(spots)
      const once = message(await arrivalFromSource(raw, opts))
      const twice = message(await arrivalFromSource(raw, opts))
      expect({ spots, bad: unstorable(once) }).toEqual({ spots, bad: [] })
      expect(twice).toEqual(once)
    }
  })
})
