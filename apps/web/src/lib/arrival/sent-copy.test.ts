import { describe, expect, it } from 'vitest'
import { forwardQuote } from '#/lib/interactions/email-draft-prefill'
import {
  APPLE_FORWARD,
  MAILBOX as FORWARDING_MAILBOX,
  OUTLOOK_FORWARD,
  bcc,
  gmailForward,
} from './fixtures'
import { arrivalFromSource, mintedIdOf } from './message'
import type { Arrival } from './message'

/**
 * A copy of mail sent from this workspace, read with the mailbox's trust in
 * the id minted here, against the parser without it. Every combination of
 * subject, body, minted header and sender: only the mailbox's own mail with
 * a minted id reads differently, and it reads on its own headers.
 */

const MAILBOX = 'anish@fund.example'
const MINTED = 'spaces-7d1e0b2a-all@fund.example'
const OUTER_ID = 'gm-outer-1@mail.gmail.com'
const OUTER_DATE = 'Tue, 22 Sep 2026 09:00:00 +0000'

const QUOTE = forwardQuote({
  from: 'jane@acme-robotics.example',
  to: [MAILBOX],
  cc: [],
  date: '2026-09-21T10:04:00.000Z',
  subject: 'Seed round',
  body: 'We are raising a seed round.',
})

const SUBJECTS = ['Seed round', 'Fwd: Seed round', 'Out of office'] as const
const BODIES = {
  plain: 'Lee, worth a look.',
  quote: `Lee, worth a look.\n\n${QUOTE}`,
} as const
const SENDERS = {
  mailbox: `Anish <${MAILBOX}>`,
  outsider: 'Jane Founder <jane@acme-robotics.example>',
} as const

const raw = (c: {
  subject: string
  body: string
  minted: boolean
  from: string
}): string =>
  [
    `From: ${c.from}`,
    'To: Lee Partner <lp@harbor-lp.example>',
    `Subject: ${c.subject}`,
    `Date: ${OUTER_DATE}`,
    `Message-ID: <${OUTER_ID}>`,
    ...(c.minted ? [`X-Spaces-Message-Id: <${MINTED}>`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    c.body,
    '',
  ].join('\r\n')

const read = (
  source: string,
  trusted: boolean,
  mailbox = MAILBOX,
): Promise<Arrival> =>
  arrivalFromSource(source, {
    mailboxAddress: mailbox,
    receivedAt: new Date('2026-09-23T00:00:00Z'),
    ...(trusted ? { trustMintedId: true as const } : {}),
  })

const cases = SUBJECTS.flatMap((subject) =>
  Object.entries(BODIES).flatMap(([bodyName, body]) =>
    [true, false].flatMap((minted) =>
      Object.entries(SENDERS).map(([senderName, from]) => ({
        name: `${subject} · ${bodyName} · ${minted ? 'minted' : 'no minted id'} · from ${senderName}`,
        subject,
        body,
        minted,
        from,
        ours: minted && senderName === 'mailbox',
      })),
    ),
  ),
)

describe('a copy read with the minted id trusted', () => {
  it('covers every combination', () => {
    expect(cases).toHaveLength(24)
  })

  for (const c of cases) {
    it(c.name, async () => {
      const source = raw(c)
      const trusted = await read(source, true)
      const reference = await read(source, false)
      if (!c.ours) {
        expect(trusted).toEqual(reference)
        return
      }
      expect(mintedIdOf(source, MAILBOX, MAILBOX)).toBe(MINTED)
      if (trusted.kind !== 'message') throw new Error(trusted.refusal.detail)
      expect(trusted.sentAs).toBe(MINTED)
      expect(trusted.message).toMatchObject({
        messageId: OUTER_ID,
        threadId: OUTER_ID,
        subject: c.subject,
        occurredAt: new Date(OUTER_DATE),
        from: { email: MAILBOX },
        forwarder: null,
        to: [{ email: 'lp@harbor-lp.example' }],
        participants: [{ email: 'lp@harbor-lp.example' }],
        forwarded: false,
        body: c.body.trim(),
      })
    })
  }

  it('still refuses the mailbox’s own copy without a Message-ID', async () => {
    const source = raw({
      subject: 'Fwd: Seed round',
      body: BODIES.quote,
      minted: true,
      from: SENDERS.mailbox,
    }).replace(`Message-ID: <${OUTER_ID}>\r\n`, '')
    expect(await read(source, true)).toMatchObject({
      kind: 'refused',
      refusal: { reason: 'no-message-id' },
    })
  })

  it('reads the forwarding mailbox’s fixtures as before', async () => {
    for (const source of [
      gmailForward(),
      OUTLOOK_FORWARD,
      APPLE_FORWARD,
      bcc({
        messageId: 'b-1@acme.io',
        from: 'Jane <jane@acme.io>',
        to: FORWARDING_MAILBOX,
        subject: 'Out of office',
      }),
      // A member's forward in, minted header and all, is not the mailbox's.
      gmailForward().replace(
        'MIME-Version',
        `X-Spaces-Message-Id: <${MINTED}>\nMIME-Version`,
      ),
    ]) {
      expect(await read(source, true, FORWARDING_MAILBOX)).toEqual(
        await read(source, false, FORWARDING_MAILBOX),
      )
    }
  })
})
