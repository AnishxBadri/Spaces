import { expect, test } from '../harness/fixtures.ts'
import { FUND_MEMBERS } from '../harness/fund.ts'
import { northlight } from '../harness/northlight.ts'
import { memberWorld } from '../harness/story.ts'
import type { MailBeat } from '../harness/story.ts'

/**
 * The rest of the team's accounts. Each member the fund journey invited
 * connects their own Gmail and Calendar, and each holds their share of the
 * story: the deals they champion, the meetings they sat in, the threads
 * they were copied on. One sync brings them all in, and what two members
 * hold is one email both can read, while what one holds stays theirs.
 *
 * The Google consent cannot run on the fakes, so the connections are written
 * by SQL as the harness writes the owner's, and aged so the history is let in.
 */

const DAY = 24 * 60 * 60 * 1000
const story = northlight()
const owner = FUND_MEMBERS[0]
const TWO_YEARS_AGO = Date.now() - 2 * 365 * DAY

test('every member’s mailbox and calendar bring their share, and what two hold is one', async ({
  sim,
}) => {
  test.setTimeout(40 * 60_000)
  const users = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string; email: string }>(
          'select id, email from "user"',
        )
      ).rows,
  )
  const idOf = new Map(users.map((u) => [u.email, u.id]))
  const team = FUND_MEMBERS.filter(
    (m) => m.email !== owner.email && idOf.has(m.email),
  )
  test.skip(team.length === 0, 'the team has not joined in this run')

  await sim.db(async (client) => {
    for (const member of team)
      for (const [product, scopes] of [
        ['gmail', ['openid', 'email', 'gmail.readonly', 'gmail.send']],
        ['calendar', ['openid', 'email', 'calendar.events.readonly']],
      ] as const)
        await client.query(
          `insert into account_connection
             (user_id, provider, product, external_email, tokens_enc, scopes, created_at)
           values ($1, 'google', $2, $3, '\\x00'::bytea, $4, $5)
           on conflict do nothing`,
          [
            idOf.get(member.email),
            product,
            member.email,
            scopes,
            new Date(TWO_YEARS_AGO),
          ],
        )
    // A connection another journey made yesterday is aged too: sync never
    // reaches behind the day a member connected.
    await client.query(
      `update account_connection set created_at = $1
        where provider = 'google' and product in ('gmail', 'calendar')
          and user_id = any($2::text[]) and created_at > $1`,
      [new Date(TWO_YEARS_AGO), team.map((m) => idOf.get(m.email))],
    )
  })

  const worlds = team.map((member) => ({
    member,
    world: memberWorld(story, member, TWO_YEARS_AGO + DAY),
  }))
  sim.world(
    worlds.flatMap(({ world }) =>
      world.lines.filter(
        (line) => line.provider === 'gmail' || line.provider === 'calendar',
      ),
    ),
  )
  const started = Date.now()
  await sim.run('plugin.gmail.sync', {}, 30 * 60_000)
  const mailMs = Date.now() - started
  await sim.run('plugin.google-calendar.sync', {}, 30 * 60_000)

  // Who holds each message: a thread with two members on it is in two mailboxes.
  const holders = new Map<string, { mail: MailBeat; who: Array<string> }>()
  for (const { member, world } of worlds)
    for (const mail of world.mails) {
      const held = holders.get(mail.messageId) ?? { mail, who: [] }
      held.who.push(member.email)
      holders.set(mail.messageId, held)
    }
  // A meeting between members only is not filed: a finding, until it is fixed.
  const meetings = new Set(
    worlds.flatMap(({ world }) =>
      world.meetings.filter((m) => !m.internal).map((m) => m.id),
    ),
  )
  console.log(
    `[team] ${team.length} members: ${worlds
      .map(
        ({ member, world }) =>
          `${member.name.split(' ').at(0) ?? ''} ${String(world.mails.length)}`,
      )
      .join(
        ', ',
      )} emails; ${holders.size} distinct, settled in ${mailMs}ms; ${meetings.size} meetings`,
  )

  const landed = await sim.db(async (client) => ({
    emails: (
      await client.query<{
        key: string
        author: string | null
        granted: Array<string>
      }>(
        `select trim(both '<>' from i.message_id) as key, n.author_id as author,
                coalesce(array(select g.user_id from email_grant g
                                where g.interaction_id = i.id), '{}') as granted
           from interaction i
           left join note n on n.entity_id = i.note_id
          where i.kind = 'email'
            and trim(both '<>' from i.message_id) = any($1::text[])`,
        [[...holders.keys()]],
      )
    ).rows,
    meetings:
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from interaction
            where kind = 'meeting' and meta ->> 'calendar_event_id' = any($1::text[])`,
          [[...meetings]],
        )
      ).rows.at(0)?.n ?? 0,
    twinnedDomains: (
      await client.query<{ domain: string }>(
        `select d.domain
           from entity e
           cross join lateral jsonb_array_elements_text(
             coalesce(e.values -> 'domains', '[]'::jsonb)) as d(domain)
          where e.kind = 'company' and e.merged_into_id is null
            and d.domain = any($1::text[])
          group by d.domain having count(distinct e.id) <> 1`,
        [
          [
            ...new Set(
              story.deals
                .filter((d) => d.deal.domain !== '')
                .map((d) => d.deal.domain),
            ),
          ],
        ],
      )
    ).rows,
  }))

  // Every message once, however many mailboxes hold it.
  expect(landed.emails).toHaveLength(holders.size)
  expect(landed.meetings).toBe(meetings.size)
  expect(landed.twinnedDomains).toEqual([])

  // Each holder reads it: one of them brought it in, the others were given
  // leave. And nobody who does not hold it was.
  const byKey = new Map(landed.emails.map((row) => [row.key, row]))
  const unread: Array<string> = []
  const leaked: Array<string> = []
  for (const [key, { mail, who }] of holders) {
    const row = byKey.get(key)
    const readers = new Set([row?.author ?? '', ...(row?.granted ?? [])])
    for (const email of who)
      if (!readers.has(idOf.get(email) ?? email))
        unread.push(`${email} cannot read "${mail.subject}"`)
    const on = new Set([mail.from, ...mail.to, ...mail.cc].map((p) => p.email))
    for (const member of FUND_MEMBERS)
      if (!on.has(member.email) && readers.has(idOf.get(member.email) ?? '-'))
        leaked.push(`${member.email} reads "${mail.subject}" and is not on it`)
  }
  expect(unread).toEqual([])
  expect(leaked).toEqual([])
  const shared = [...holders.values()].filter((h) => h.who.length > 1).length
  console.log(
    `[team] ${shared} emails are in two or more of the team's mailboxes, each one email`,
  )
  expect(await sim.failedRuns()).toEqual([])
})
