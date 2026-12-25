import type { BrowserContext, Page } from '@playwright/test'
import { FUND_MEMBERS } from '../harness/fund.ts'
import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'
import { joinByInvite } from '../harness/team.ts'

const HOUR = 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()

const MEMBER = FUND_MEMBERS.find((m) => m.name === 'Kabir Rao')

const ALONE = 'Corvane Labs — our seed deck, for Kabir'
const ALONE_WORDS = 'ninety days of runway before the bridge'
const BOTH = 'Corvane Labs — data room is open'
const BOTH_WORDS = 'the data room password is corvane-sim'
const REPLY = 'Thanks Leela. Kabir here: Monday at eleven suits us both.'
const EVENT = 'evt-corvane-partners'

/**
 * Two members' mailboxes. A second member connects their own Gmail and
 * Calendar, and each syncs on its own: mail to them alone is theirs, mail to
 * both is one email both read, they reply from their own mailbox, and an
 * event on both calendars is one meeting.
 * - The Google consent cannot run on the fakes, so the member's connections
 *   are written by SQL, as the harness writes the owner's.
 * - It holds after `fund`, which invited the member; run alone it invites.
 */
test('a second member’s own mailbox and calendar sync, and what both hold is one', async ({
  sim,
  simPage: owner,
  browser,
}) => {
  test.setTimeout(180_000)
  if (MEMBER === undefined) throw new Error('no member named Kabir Rao')

  // The member, signed in in a browser of their own.
  const known = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          'select id from "user" where email = $1',
          [MEMBER.email],
        )
      ).rows.length > 0,
  )
  let theirs: BrowserContext
  if (known) {
    theirs = await browser.newContext()
    const login = await theirs.newPage()
    await login.goto(`${sim.url}/login`)
    await login.getByLabel('Email', { exact: true }).fill(MEMBER.email)
    await login.getByLabel('Password', { exact: true }).fill(MEMBER.password)
    await login.getByRole('button', { name: 'Sign in' }).click()
    await expect(login).toHaveURL(`${sim.url}/today`)
    await login.close()
  } else
    theirs = await joinByInvite({
      admin: owner,
      browser,
      url: sim.url,
      db: sim.db,
      who: MEMBER,
    })
  const member = await theirs.newPage()

  // Their Gmail and Calendar, connected a day ago.
  const memberId = await sim.db(async (client) => {
    const id = (
      await client.query<{ id: string }>(
        'select id from "user" where email = $1',
        [MEMBER.email],
      )
    ).rows.at(0)?.id
    if (id === undefined) throw new Error('the member does not exist')
    for (const [product, scopes] of [
      ['gmail', ['openid', 'email', 'gmail.readonly', 'gmail.send']],
      ['calendar', ['openid', 'email', 'calendar.events.readonly']],
    ] as const)
      await client.query(
        `insert into account_connection
           (user_id, provider, product, external_email, tokens_enc, scopes, created_at)
         values ($1, 'google', $2, $3, '\\x00'::bytea, $4, $5)
         on conflict do nothing`,
        [id, product, MEMBER.email, scopes, new Date(Date.now() - 24 * HOUR)],
      )
    return id
  })

  const founder = 'Leela Varghese <leela@corvane.example>'
  sim.world([
    // (a) To the member alone: in their mailbox only.
    {
      provider: 'gmail',
      op: 'deliver',
      account: MEMBER.email,
      message: {
        id: 'm-corvane-alone',
        threadId: 't-corvane-alone',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'corvane-alone@mail.corvane.example',
        from: founder,
        to: [MEMBER.email],
        subject: ALONE,
        body: `Hi Kabir, the deck is attached. Honestly: ${ALONE_WORDS}. Leela`,
      },
    },
    // (b) To both: the same message in each mailbox, under its own id.
    ...[SIM_OWNER.email, MEMBER.email].map((account, index) => ({
      provider: 'gmail' as const,
      op: 'deliver',
      account,
      message: {
        id: `m-corvane-both-${String(index)}`,
        threadId: `t-corvane-both-${String(index)}`,
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'corvane-both@mail.corvane.example',
        from: founder,
        to: [SIM_OWNER.email, MEMBER.email],
        subject: BOTH,
        body: `Hi Arjun and Kabir, ${BOTH_WORDS}. Leela`,
      },
    })),
  ])
  await sim.run('plugin.gmail.sync')
  expect(await sim.failedRuns()).toEqual([])
  const company = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select id from entity where kind = 'company' and canonical_name = 'Corvane'`,
        )
      ).rows.at(0)?.id,
  )
  expect(company, 'the company').toBeDefined()

  /** Open a thread from the company's Interactions. */
  const openThread = async (page: Page, subject: string) => {
    await page.goto(`${sim.url}/companies/${company}?tab=interactions`)
    await page
      .locator('li[data-thread]', { hasText: subject })
      .getByText(subject)
      .click()
    const window = page.getByRole('dialog')
    await expect(window.getByText('Leela Varghese')).toBeVisible()
    return window
  }
  const search = async (page: Page, words: string) => {
    await page.goto(`${sim.url}/today`)
    await page.getByRole('button', { name: /Search or jump to/ }).click()
    const palette = page.getByRole('dialog')
    await palette.getByRole('combobox').fill(words)
    return palette
  }
  /** Each email's body owner and how many rows its Message-ID has. */
  const heldAs = (messageId: string) =>
    sim.db(async (client) =>
      (
        await client.query<{ author: string | null; rows: number }>(
          `select max(n.author_id) as author, count(*)::int as rows
               from interaction i left join note n on n.entity_id = i.note_id
              where i.message_id = $1`,
          [messageId],
        )
      ).rows.at(0),
    )

  // (a) Theirs alone: the member reads it; the owner sees the row and not
  // the words, in the thread and in search.
  expect(await heldAs('corvane-alone@mail.corvane.example')).toEqual({
    author: memberId,
    rows: 1,
  })
  await expect(await openThread(member, ALONE)).toContainText(ALONE_WORDS)
  await expect(await search(member, 'runway before the bridge')).toContainText(
    ALONE_WORDS,
  )
  const ownersView = await openThread(owner, ALONE)
  await expect(ownersView).toContainText(`Private to ${MEMBER.name}’s mailbox`)
  await expect(ownersView).not.toContainText(ALONE_WORDS)
  const ownersSearch = await search(owner, 'runway before the bridge')
  await expect(ownersSearch.getByText(/Nothing found|Passages/)).toBeVisible()
  await expect(ownersSearch).not.toContainText(ALONE_WORDS)

  // (b) In both mailboxes: one row, and both read it.
  const both = await heldAs('corvane-both@mail.corvane.example')
  expect(both?.rows).toBe(1)
  await expect(await openThread(owner, BOTH)).toContainText(BOTH_WORDS)
  await expect(await openThread(member, BOTH)).toContainText(BOTH_WORDS)

  // (c) The member replies from the record, from their own mailbox.
  const thread = await openThread(member, ALONE)
  await thread.getByRole('button', { name: 'Reply', exact: true }).click()
  await member
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill(REPLY)
  await member.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(member.getByText('Connect Gmail to send')).toHaveCount(0)
  await member.getByRole('button', { name: 'Send', exact: true }).click()
  await sim.settle()
  await sim.run('plugin.gmail.sync')
  const sent = await sim.db(
    async (client) =>
      (
        await client.query<{
          sender: string
          author: string | null
          ownerHolds: boolean
        }>(
          `select i.meta ->> 'from' as sender, n.author_id as author,
                  exists (select 1 from email_grant g
                           where g.interaction_id = i.id and g.user_id = u.id) as "ownerHolds"
             from interaction i
             left join note n on n.entity_id = i.note_id
             join "user" u on u.email = $1
            where i.kind = 'email' and i.meta ->> 'snippet' like 'Thanks Leela%'`,
          [SIM_OWNER.email],
        )
      ).rows,
  )
  // Sent by the member's mailbox, synced back from it, and in no mailbox
  // of the owner's.
  expect(sent).toEqual([
    { sender: MEMBER.email, author: memberId, ownerHolds: false },
  ])

  // (d) One event on both calendars is one meeting.
  const start = Date.now() - 2 * HOUR
  const attendees = (self: string) =>
    [SIM_OWNER, MEMBER].map((m) => ({
      email: m.email,
      displayName: m.name,
      responseStatus: 'accepted' as const,
      ...(m.email === self ? { self: true } : {}),
      ...(m.email === SIM_OWNER.email ? { organizer: true } : {}),
    }))
  sim.world(
    [SIM_OWNER.email, MEMBER.email].map((account) => ({
      provider: 'calendar' as const,
      op: 'put',
      account,
      event: {
        id: EVENT,
        iCalUID: `${EVENT}@google.com`,
        status: 'confirmed',
        summary: 'Corvane Labs — partners meeting',
        start: { dateTime: iso(start) },
        end: { dateTime: iso(start + HOUR) },
        organizer: {
          email: SIM_OWNER.email,
          ...(account === SIM_OWNER.email ? { self: true } : {}),
        },
        attendees: [
          ...attendees(account),
          {
            email: 'leela@corvane.example',
            displayName: 'Leela Varghese',
            responseStatus: 'accepted',
          },
        ],
      },
    })),
  )
  await sim.run('plugin.google-calendar.sync')
  const calendar = await sim.db(async (client) => ({
    meetings: (
      await client.query<{ n: number }>(
        `select count(*)::int as n from interaction
          where kind = 'meeting' and meta ->> 'calendar_event_id' = $1`,
        [EVENT],
      )
    ).rows.at(0)?.n,
    summary: (
      await client.query<{ summary: string | null }>(
        `select summary from job_run where queue = 'plugin.google-calendar.sync'
          order by started_at desc limit 1`,
      )
    ).rows.at(0)?.summary,
  }))
  expect(calendar).toEqual({
    meetings: 1,
    summary: '2 of 2 connections synced',
  })
  expect(await sim.failedRuns()).toEqual([])
  await theirs.close()
})
