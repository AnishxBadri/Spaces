import { expect, test } from '../harness/fixtures.ts'
import { buildFund, fundTraffic } from '../harness/fund.ts'

/**
 * A mailbox on the day it is connected. One sync takes a batch of first
 * emails and their first calls at once, as a real one does, and each has to
 * land on its own company: the one the import already made when this runs
 * after the fund, a new one when it runs alone, and never two for a domain.
 *
 * Sixty emails by default, because the queues drain one job every two
 * seconds each and the journey waits for them: `SIM_VOLUME_MAIL=300` is the
 * same check at ten minutes.
 */

const mail = Number(process.env.SIM_VOLUME_MAIL ?? '60')
const meetings = Number(process.env.SIM_VOLUME_MEETINGS ?? '10')
const fund = buildFund({ deals: Number(process.env.SIM_FUND_DEALS ?? '2141') })
const traffic = fundTraffic(fund, { mail, meetings })

test('a mailbox of first emails and their calls land once each, on the right companies', async ({
  sim,
}) => {
  test.setTimeout(30 * 60_000)
  expect(traffic.senders.length).toBeGreaterThan(0)
  sim.world(traffic.lines)

  const started = Date.now()
  await sim.run('plugin.gmail.sync', {}, 20 * 60_000)
  const mailMs = Date.now() - started
  await sim.run('plugin.google-calendar.sync', {}, 20 * 60_000)
  console.log(
    `[volume] ${traffic.senders.length} emails settled in ${mailMs}ms, ${traffic.events.length} calls in ${Date.now() - started - mailMs}ms`,
  )

  const emails = traffic.senders.map((s) => s.email)
  const domains = traffic.senders.map((s) => s.domain)
  const held = await sim.db(async (client) => ({
    messages:
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from interaction
            where kind = 'email' and meta ->> 'from' = any($1::text[])`,
          [emails],
        )
      ).rows.at(0)?.n ?? 0,
    calls:
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from interaction
            where kind = 'meeting' and meta ->> 'calendar_event_id' = any($1::text[])`,
          [traffic.events],
        )
      ).rows.at(0)?.n ?? 0,
    // A domain is one company's, however its mail arrived.
    companiesPerDomain: (
      await client.query<{ domain: string; n: number }>(
        `select d.domain, count(distinct e.id)::int as n
           from entity e
           cross join lateral jsonb_array_elements_text(
             coalesce(e.values -> 'domains', '[]'::jsonb)) as d(domain)
          where e.kind = 'company' and e.merged_into_id is null
            and d.domain = any($1::text[])
          group by d.domain`,
        [domains],
      )
    ).rows,
    // And an address is one person's.
    peoplePerEmail: (
      await client.query<{ email: string; n: number }>(
        `select m.email, count(distinct e.id)::int as n
           from entity e
           cross join lateral jsonb_array_elements_text(
             coalesce(e.values -> 'emails', '[]'::jsonb)) as m(email)
          where e.kind = 'person' and e.merged_into_id is null
            and m.email = any($1::text[])
          group by m.email`,
        [emails],
      )
    ).rows,
  }))

  expect(held.messages).toBe(traffic.senders.length)
  expect(held.calls).toBe(traffic.events.length)
  expect(held.companiesPerDomain).toHaveLength(new Set(domains).size)
  expect(held.companiesPerDomain.filter((row) => row.n !== 1)).toEqual([])
  expect(held.peoplePerEmail).toHaveLength(new Set(emails).size)
  expect(held.peoplePerEmail.filter((row) => row.n !== 1)).toEqual([])
  expect(await sim.failedRuns()).toEqual([])
})
