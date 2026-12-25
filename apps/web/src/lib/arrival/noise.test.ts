import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAIL_EXCLUDE,
  internalMailRefusal,
  isRoleSender,
  mailExclusion,
  meetingRefusal,
  refusal,
  senderEntry,
} from './noise'
import type {
  MeetingNoiseInput,
  MeetingNoiseReason,
  NoiseInput,
  NoiseReason,
} from './noise'
import { decideParticipants } from './participants'

/**
 * The noise refusals, as a fixture table and nothing else — no
 * database, no parser. Each row is one header shape a mailbox really sees and
 * the verdict it must get; `null` is "write it".
 */

const clean: NoiseInput = {
  messageId: 'CAF=abc123@mail.gmail.com',
  autoSubmitted: null,
  xAutoreply: false,
  listUnsubscribe: false,
  precedence: null,
  sender: 'jane@acme.io',
  subject: 'Seed round — deck attached',
}

const TABLE: ReadonlyArray<{
  name: string
  input: Partial<NoiseInput>
  verdict: NoiseReason | null
}> = [
  { name: 'a founder writing to the fund', input: {}, verdict: null },
  {
    name: 'no Message-ID header',
    input: { messageId: null },
    verdict: 'no-message-id',
  },
  {
    name: 'an empty Message-ID',
    input: { messageId: '  ' },
    verdict: 'no-message-id',
  },
  {
    name: 'Auto-Submitted: auto-replied (an out-of-office)',
    input: { autoSubmitted: 'auto-replied' },
    verdict: 'auto-submitted',
  },
  {
    name: 'Auto-Submitted: auto-generated (a system notice)',
    input: { autoSubmitted: 'auto-generated' },
    verdict: 'auto-submitted',
  },
  {
    name: 'Auto-Submitted: no is a human',
    input: { autoSubmitted: 'no' },
    verdict: null,
  },
  {
    name: 'X-Autoreply',
    input: { xAutoreply: true },
    verdict: 'auto-submitted',
  },
  {
    name: 'a forwarded out-of-office, headers lost, subject kept',
    input: { subject: 'Automatic reply: Seed round' },
    verdict: 'auto-submitted',
  },
  {
    name: 'an Out of Office subject',
    input: { subject: 'Out of Office: back on the 3rd' },
    verdict: 'auto-submitted',
  },
  {
    name: 'a newsletter with List-Unsubscribe',
    input: { listUnsubscribe: true },
    verdict: 'list-mail',
  },
  {
    name: 'Precedence: bulk',
    input: { precedence: 'bulk' },
    verdict: 'list-mail',
  },
  {
    name: 'Precedence: list',
    input: { precedence: 'List' },
    verdict: 'list-mail',
  },
  {
    name: 'noreply@',
    input: { sender: 'noreply@docsend.com' },
    verdict: 'role-sender',
  },
  {
    name: 'no-reply+tag@',
    input: { sender: 'no-reply+abc@accounts.google.com' },
    verdict: 'role-sender',
  },
  {
    name: 'mailer-daemon@ (a bounce)',
    input: { sender: 'MAILER-DAEMON@mx.example' },
    verdict: 'role-sender',
  },
  {
    name: 'calendar-notification@',
    input: { sender: 'calendar-notification@google.com' },
    verdict: 'role-sender',
  },
  {
    name: 'hello@ is a founder, not a machine',
    input: { sender: 'hello@acme.io' },
    verdict: null,
  },
  {
    name: 'founders@ is a founder, not a machine',
    input: { sender: 'founders@acme.io' },
    verdict: null,
  },
  {
    name: 'no Message-ID outranks a list header',
    input: { messageId: null, listUnsubscribe: true },
    verdict: 'no-message-id',
  },
]

describe('refusal — the noise table', () => {
  it.each(TABLE)('$name', ({ input, verdict }) => {
    expect(refusal({ ...clean, ...input })?.reason ?? null).toBe(verdict)
  })

  it('says why, in words the job_run row can carry', () => {
    expect(refusal({ ...clean, autoSubmitted: 'auto-replied' })?.detail).toBe(
      'Auto-Submitted: auto-replied',
    )
    expect(refusal({ ...clean, sender: 'noreply@x.io' })?.detail).toBe(
      'sent by noreply@x.io',
    )
  })
})

describe('isRoleSender', () => {
  it('reads the local part only, before any +tag', () => {
    expect(isRoleSender('notifications+deals@github.com')).toBe(true)
    expect(isRoleSender('noreply.person@acme.io')).toBe(false)
    expect(isRoleSender('not-an-address')).toBe(false)
  })
})

/**
 * The calendar's refusals, as a table over the participants module's own
 * decisions — the fund is `fund.example`, with one member on Gmail. No
 * database: the attendee lists go through `decideParticipants` as the lane
 * hands them over.
 */
describe('meetingRefusal — the calendar table', () => {
  const decisions = (...emails: Array<string>) =>
    decideParticipants({
      from: null,
      to: emails.map((email) => ({ email, name: null })),
      cc: [],
      ownDomains: ['fund.example'],
      memberEmails: ['anish@fund.example', 'a.partner@gmail.com'],
    })
  const external: MeetingNoiseInput = {
    status: 'scheduled',
    selfRsvp: 'accepted',
    decisions: decisions('anish@fund.example', 'jane@acme-robotics.io'),
    exclude: null,
    titleNamesRecord: false,
  }
  const excluding = (...senders: Array<string>) => ({ senders, labels: [] })

  const CALENDAR: ReadonlyArray<{
    name: string
    input: Partial<MeetingNoiseInput>
    verdict: MeetingNoiseReason | null
  }> = [
    { name: 'a founder on the invite', input: {}, verdict: null },
    {
      name: 'a lawyer on Gmail is outside too',
      input: { decisions: decisions('anish@fund.example', 'lawyer@gmail.com') },
      verdict: null,
    },
    {
      name: 'the partner standup: every attendee a member',
      input: {
        decisions: decisions('anish@fund.example', 'a.partner@gmail.com'),
      },
      verdict: 'internal',
    },
    {
      name: 'a colleague at the fund’s own domain who is not a member',
      input: { decisions: decisions('anish@fund.example', 'ops@fund.example') },
      verdict: 'internal',
    },
    {
      name: 'members and a machine',
      input: {
        decisions: decisions('anish@fund.example', 'noreply@zoom.us'),
      },
      verdict: 'internal',
    },
    {
      name: 'a solo block with no attendees',
      input: { decisions: decisions() },
      verdict: 'internal',
    },
    {
      name: 'declined by the owner',
      input: { selfRsvp: 'declined' },
      verdict: 'declined',
    },
    {
      name: 'tentative is still a meeting',
      input: { selfRsvp: 'tentative' },
      verdict: null,
    },
    {
      name: 'the owner not on the list',
      input: { selfRsvp: null },
      verdict: null,
    },
    {
      name: 'cancelled before it was seen',
      input: { status: 'cancelled' },
      verdict: 'cancelled',
    },
    {
      name: 'every outside attendee on the mailbox exclude list',
      input: {
        decisions: decisions(
          'anish@fund.example',
          'jane@acme-robotics.io',
          'dr.rao@smiles-dental.example',
        ),
        exclude: excluding('acme-robotics.io', 'dr.rao@smiles-dental.example'),
      },
      verdict: 'excluded',
    },
    {
      name: 'one outside attendee the list does not name keeps it',
      input: {
        decisions: decisions(
          'anish@fund.example',
          'jane@acme-robotics.io',
          'dr.rao@smiles-dental.example',
        ),
        exclude: excluding('smiles-dental.example'),
      },
      verdict: null,
    },
    {
      name: 'the committee on a deal: members only, its title names the company',
      input: {
        decisions: decisions('anish@fund.example', 'a.partner@gmail.com'),
        titleNamesRecord: true,
      },
      verdict: null,
    },
    {
      name: 'members only under an exclude list, the title naming a company',
      input: {
        decisions: decisions('anish@fund.example', 'a.partner@gmail.com'),
        exclude: excluding('acme-robotics.io'),
        titleNamesRecord: true,
      },
      verdict: null,
    },
    {
      name: 'a title naming a company does not lift the exclude list',
      input: {
        exclude: excluding('acme-robotics.io'),
        titleNamesRecord: true,
      },
      verdict: 'excluded',
    },
    {
      name: 'declined outranks a title naming a company',
      input: {
        selfRsvp: 'declined',
        decisions: decisions('anish@fund.example'),
        titleNamesRecord: true,
      },
      verdict: 'declined',
    },
    {
      name: 'cancelled outranks internal',
      input: { status: 'cancelled', decisions: decisions() },
      verdict: 'cancelled',
    },
  ]

  it.each(CALENDAR)('$name', ({ input, verdict }) => {
    expect(meetingRefusal({ ...external, ...input })?.reason ?? null).toBe(
      verdict,
    )
  })
})

/**
 * The synced mailbox's `internal` refusal over the same decisions, a message's
 * From, To and Cc as the synced lane hands them over; the fund is
 * `fund.example` with one member on Gmail.
 */
describe('internalMailRefusal — a synced message with nobody outside', () => {
  const decisions = (from: string, to: Array<string>, cc: Array<string> = []) =>
    decideParticipants({
      from: { email: from, name: null },
      to: to.map((email) => ({ email, name: null })),
      cc: cc.map((email) => ({ email, name: null })),
      ownDomains: ['fund.example'],
      memberEmails: ['anish@fund.example', 'a.partner@gmail.com'],
    })

  it('refuses a message between members only', () => {
    expect(
      internalMailRefusal({
        forwarded: false,
        decisions: decisions('anish@fund.example', ['a.partner@gmail.com']),
      }),
    ).toEqual({
      reason: 'internal',
      detail: 'nobody from outside the workspace',
    })
  })

  it('refuses one copied only to the fund’s own domain and a machine', () => {
    expect(
      internalMailRefusal({
        forwarded: false,
        decisions: decisions(
          'a.partner@gmail.com',
          ['ops@fund.example'],
          ['notifications@docsend.example'],
        ),
      })?.reason,
    ).toBe('internal')
  })

  it('keeps a member’s message with an outside cc', () => {
    expect(
      internalMailRefusal({
        forwarded: false,
        decisions: decisions(
          'anish@fund.example',
          ['a.partner@gmail.com'],
          ['jane@acme-robotics.io'],
        ),
      }),
    ).toBeNull()
  })

  it('keeps a forward between members: a member forwarded it on purpose', () => {
    expect(
      internalMailRefusal({
        forwarded: true,
        decisions: decisions('anish@fund.example', ['a.partner@gmail.com']),
      }),
    ).toBeNull()
  })
})

describe("mailExclusion — a connected mailbox's exclude list", () => {
  const founder = {
    sender: 'jane@acme.io',
    participants: ['anish@fund.example', 'cfo@acme.io'],
    labels: ['INBOX'],
  }
  const TABLE_EXCLUDE: ReadonlyArray<{
    name: string
    input: Partial<typeof founder>
    senders?: ReadonlyArray<string>
    excluded: boolean
  }> = [
    { name: 'a founder, the default list', input: {}, excluded: false },
    {
      name: 'a Promotions label',
      input: { labels: ['INBOX', 'promotions'] },
      excluded: true,
    },
    {
      name: 'a noreply@ sender, whatever the domain',
      input: { sender: 'NoReply+receipts@saas.example' },
      excluded: true,
    },
    {
      name: 'a notifications@ address copied on a real thread',
      input: { participants: ['notifications@github.com'] },
      excluded: false,
    },
    {
      name: 'a list-service bounce domain, as a subdomain',
      input: { sender: 'bounce@mail.mcsv.net' },
      excluded: true,
    },
    {
      name: 'a domain the owner added, on the Cc line',
      input: { participants: ['someone@family.example'] },
      senders: ['@Family.example'],
      excluded: true,
    },
    {
      name: 'a domain the owner added does not catch a lookalike',
      input: { sender: 'x@notfamily.example' },
      senders: ['family.example'],
      excluded: false,
    },
    {
      name: 'an address the owner added',
      input: { sender: 'calendar-notification@google.com' },
      excluded: true,
    },
  ]
  for (const row of TABLE_EXCLUDE)
    it(row.name, () => {
      const exclude =
        row.senders === undefined
          ? DEFAULT_MAIL_EXCLUDE
          : { ...DEFAULT_MAIL_EXCLUDE, senders: row.senders }
      const verdict = mailExclusion({ ...founder, ...row.input }, exclude)
      expect(verdict?.reason ?? null).toBe(row.excluded ? 'excluded' : null)
    })

  it('reads entries as domains, addresses or local parts, and nothing else', () => {
    expect(senderEntry(' @Acme.IO ')).toBe('acme.io')
    expect(senderEntry('noreply@')).toBe('noreply@')
    expect(senderEntry('jane@acme.io')).toBe('jane@acme.io')
    expect(senderEntry('not a domain')).toBeNull()
    expect(senderEntry('@')).toBeNull()
    for (const entry of DEFAULT_MAIL_EXCLUDE.senders)
      expect(senderEntry(entry)).toBe(entry)
  })
})
