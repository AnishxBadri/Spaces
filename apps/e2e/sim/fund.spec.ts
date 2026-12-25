import type { Page } from '@playwright/test'
import type { Client } from 'pg'
import { expect, test } from '../harness/fixtures.ts'
import {
  FUND_MEMBERS,
  FUND_SPACES,
  FUND_STAGE_IN_APP,
  buildFund,
} from '../harness/fund.ts'
import { joinByInvite } from '../harness/team.ts'

/**
 * Day zero of the invented fund, through the app's own doors: the team joins
 * by invite, the admin makes the dozen spaces the fund thinks in, and three
 * years of an old tracker's export go in through Import, its hand-typed
 * sector labels folded into those spaces.
 *
 * The tests run in order and each builds on the one before, as a first week
 * does. `SIM_FUND_DEALS` shrinks the export for a quick run; unset, it is the
 * full size, because how the import behaves at that size is part of what this
 * is here to find out.
 */

const size = Number(process.env.SIM_FUND_DEALS ?? '2141')
const fund = buildFund({ deals: size })

test.describe.configure({ mode: 'serial' })

/** A count as the app may write it: with or without the thousands comma. */
const grouped = (n: number) => n.toLocaleString('en-US').replace(/,/g, ',?')

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Upload a sheet on Import and choose what its rows become. */
async function upload(
  page: Page,
  url: string,
  file: { name: string; csv: string },
  object: string,
) {
  await page.goto(`${url}/import`)
  await page.getByLabel('Choose a spreadsheet').setInputFiles({
    name: file.name,
    mimeType: 'text/csv',
    buffer: Buffer.from(file.csv),
  })
  await page.getByRole('combobox', { name: 'Object' }).click()
  await page.getByRole('option', { name: object, exact: true }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('Column mapping').waitFor()
}

/**
 * Wait for the newest import to finish writing. A full export takes minutes,
 * longer than the queues' own settle waits, so this asks the batch itself.
 */
async function committed(
  db: <T>(run: (client: Client) => Promise<T>) => Promise<T>,
  timeoutMs = 30 * 60_000,
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await db(
      async (client) =>
        (
          await client.query<{ status: string }>(
            'select status::text as status from import_batch order by created_at desc limit 1',
          )
        ).rows.at(0)?.status,
    )
    if (status === 'committed') return
    if (status === 'failed') throw new Error('[fund] the import failed')
    if (Date.now() > deadline)
      throw new Error(`[fund] the import is still ${status ?? 'missing'}`)
    await new Promise((r) => setTimeout(r, 1000))
  }
}

test('the team joins by invite', async ({ sim, simPage: page, browser }) => {
  test.setTimeout(180_000)
  for (const member of FUND_MEMBERS.filter((m) => m.role === 'member')) {
    const theirs = await joinByInvite({
      admin: page,
      browser,
      url: sim.url,
      db: sim.db,
      who: member,
    })
    await theirs.close()
  }

  await page.goto(`${sim.url}/settings/members`)
  for (const member of FUND_MEMBERS)
    await expect(page.getByText(member.email)).toBeVisible()
})

test('the admin makes the spaces the fund thinks in', async ({
  sim,
  simPage: page,
}) => {
  for (const space of FUND_SPACES) {
    await page.goto(`${sim.url}/spaces`)
    await page.getByRole('button', { name: 'New space', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New space' })
    await dialog.getByLabel('Name').fill(space.name)
    await dialog.locator('button[type="submit"]').click()
    await expect(dialog).toBeHidden()
  }
  const names = await sim.db(async (client) =>
    (
      await client.query<{ name: string }>(
        `select e.canonical_name as name from space s
           join entity e on e.id = s.entity_id where s.archived_at is null`,
      )
    ).rows.map((row) => row.name),
  )
  for (const space of FUND_SPACES) expect(names).toContain(space.name)
})

test('the old export goes in as companies, its labels folded into spaces', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(45 * 60_000)
  // Other journeys in this workspace have made companies of their own.
  const companies = () =>
    sim.db(
      async (client) =>
        (
          await client.query<{ n: number }>(
            `select count(*)::int as n from entity
              where kind = 'company' and merged_into_id is null`,
          )
        ).rows.at(0)?.n ?? 0,
    )
  const before = await companies()
  await upload(
    page,
    sim.url,
    { name: 'northlight-deals.csv', csv: fund.dealsCsv },
    'Companies',
  )

  // The wizard reads the headers itself: name, the website as the identity,
  // the description, and Industry as spaces.
  await expect(page.getByLabel('Map column A · Company Name')).toContainText(
    'Name',
  )
  await expect(page.getByLabel('Map column B · Website')).toContainText(
    'Domain',
  )
  await expect(page.getByLabel('Map column G · Industry')).toContainText(
    'Spaces',
  )

  // Each label the old tool held takes the space it belongs in. A label
  // spelled as a space is already there; every other one is a pick.
  const wanted = new Map<string, string>()
  for (const deal of fund.deals)
    for (const label of deal.labels) {
      const space = FUND_SPACES.find((s) => s.labels.includes(label))
      if (space !== undefined) wanted.set(label.toLowerCase(), space.name)
    }
  let picks = 0
  for (const [label, space] of wanted) {
    const picker = page
      .getByRole('region', { name: 'Labels in G · Industry' })
      .getByRole('combobox', {
        name: new RegExp(`^Space for ${escaped(label)}$`, 'i'),
      })
    if ((await picker.innerText()).trim() === space) continue
    // The last picker's list fades out after its choice. Wait for it to be
    // gone, or this click can land in that list and choose for the wrong
    // label.
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await picker.click()
    await page
      .getByRole('listbox')
      .getByRole('option', { name: space, exact: true })
      .click()
    await expect(picker).toHaveText(space)
    picks++
  }
  console.log(
    `[fund] ${wanted.size} labels: ${picks} picked by hand, ${wanted.size - picks} fitted by name`,
  )

  await page.getByRole('button', { name: 'Continue' }).click()
  // The plan: every row a new company, none colliding.
  await expect(
    page.getByRole('heading', {
      name: new RegExp(`^${grouped(fund.deals.length)} create · 0 attach\\.$`),
    }),
  ).toBeVisible({ timeout: 300_000 })
  const started = Date.now()
  await page.getByRole('button', { name: /^Commit .* rows$/ }).click()
  await committed(sim.db)
  await sim.settle()
  console.log(`[fund] commit settled in ${Date.now() - started}ms`)

  // What the old tool held is what the app now holds: every company once,
  // and each space holding the companies whose labels fold into it.
  const held = await sim.db(async (client) => ({
    bySpace: new Map(
      (
        await client.query<{ name: string; n: number }>(
          `select s.canonical_name as name, count(*)::int as n
             from entity_space es
             join entity s on s.id = es.space_id
             join entity c on c.id = es.entity_id and c.kind = 'company'
            group by s.canonical_name`,
        )
      ).rows.map((row) => [row.name, row.n]),
    ),
  }))
  expect((await companies()) - before).toBe(fund.deals.length)
  for (const [space, count] of fund.expected.bySpace)
    expect(held.bySpace.get(space), space).toBe(count)
  expect(await sim.failedRuns()).toEqual([])
})

/** Give one column of the mapping step its target. */
async function mapColumn(page: Page, column: string, target: RegExp) {
  const picker = page.getByLabel(`Map column ${column}`)
  await picker.click()
  await page.getByRole('option', { name: target }).first().click()
  await expect(picker).toContainText(target)
}

/** From the mapping step: plan, commit, and wait until the rows are written. */
async function commit(
  page: Page,
  db: <T>(run: (client: Client) => Promise<T>) => Promise<T>,
) {
  await page.getByRole('button', { name: 'Continue' }).click()
  const button = page.getByRole('button', { name: /^Commit .* rows$/ })
  await button.waitFor({ timeout: 300_000 })
  const plan = await page.getByRole('heading', { level: 1 }).innerText()
  await button.click()
  await committed(db)
  return plan
}

test('the founders go in as people, each on their company', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(45 * 60_000)
  await upload(
    page,
    sim.url,
    { name: 'northlight-founders.csv', csv: fund.peopleCsv },
    'People',
  )
  await mapColumn(page, 'A · Founder Name', /^Name/)
  await mapColumn(page, 'B · Founder Email', /^Email/)
  await mapColumn(page, 'C · Company Name', /^Companies/)
  console.log(`[fund] people plan: ${await commit(page, sim.db)}`)
  await sim.settle()

  const people = await sim.db(
    async (client) =>
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from entity
            where kind = 'person' and merged_into_id is null`,
        )
      ).rows.at(0)?.n ?? 0,
  )
  // One person per founder's address; the team's own records are people too.
  expect(people).toBeGreaterThanOrEqual(fund.expected.founders)
  expect(await sim.failedRuns()).toEqual([])
})

test('the deals go in on their companies, staged and owned', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(45 * 60_000)
  await upload(
    page,
    sim.url,
    { name: 'northlight-pipeline.csv', csv: fund.dealsSheetCsv },
    'Deals',
  )
  await mapColumn(page, 'A · Deal', /^Name/)
  await mapColumn(page, 'B · Company', /^Company/)
  await mapColumn(page, 'C · Stage', /^Stage/)
  await mapColumn(page, 'D · Owner', /^Owner/)
  await mapColumn(page, 'E · Spaces', /^Spaces/)

  // The old tool's stages: one spelled as an app stage but for case, spaces
  // or punctuation reads by itself; each other one is a pick in the panel.
  const values = page.getByRole('region', { name: 'Values in C · Stage' })
  await values.waitFor()
  let stagePicks = 0
  for (const [old, app] of FUND_STAGE_IN_APP) {
    const picker = values.getByRole('combobox', {
      name: `Option for ${old}`,
      exact: true,
    })
    if ((await picker.count()) === 0) continue
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await picker.click()
    await page
      .getByRole('listbox')
      .getByRole('option', { name: app.label, exact: true })
      .click()
    await expect(picker).toHaveText(app.label)
    stagePicks++
  }
  console.log(
    `[fund] ${FUND_STAGE_IN_APP.size} old stages: ${stagePicks} picked by hand`,
  )
  console.log(`[fund] deals plan: ${await commit(page, sim.db)}`)
  await sim.settle()

  const held = await sim.db(async (client) => ({
    byStage: new Map(
      (
        await client.query<{ stage: string; n: number }>(
          `select values->>'stage' as stage, count(*)::int as n from entity
            where kind = 'deal' and merged_into_id is null group by 1`,
        )
      ).rows.map((row) => [row.stage, row.n]),
    ),
    byOwner: new Map(
      (
        await client.query<{ email: string; n: number }>(
          `select u.email, count(*)::int as n from entity e
             join "user" u on u.id = e.values->>'owner'
            where e.kind = 'deal' and e.merged_into_id is null group by 1`,
        )
      ).rows.map((row) => [row.email, row.n]),
    ),
  }))
  console.log('[fund] deals by stage', [...held.byStage])
  for (const [stage, count] of fund.expected.byAppStage)
    expect(held.byStage.get(stage), stage).toBe(count)
  // The Owner column names the champions. One name is that member. A deal
  // naming two skips the cell, because the field takes one member, and
  // takes the owner's default: the admin, who ran the import.
  for (const [email, count] of fund.expected.byOwner)
    expect(held.byOwner.get(email), email).toBe(count)
  const twoNamed = fund.deals
    .filter((d) => d.champions.length > 1)
    .map((d) => d.company)
  const ownersOfTwo = await sim.db(async (client) =>
    (
      await client.query<{ email: string }>(
        `select u.email from entity e
           join "user" u on u.id = e.values->>'owner'
          where e.kind = 'deal' and e.merged_into_id is null
            and e.canonical_name = any($1)`,
        [twoNamed],
      )
    ).rows.map((row) => row.email),
  )
  console.log(
    `[fund] ${twoNamed.length} deals name two champions; their owner: ${[...new Set(ownersOfTwo)].join(', ')}`,
  )
  expect(ownersOfTwo).toEqual(twoNamed.map(() => FUND_MEMBERS[0].email))
  expect(await sim.failedRuns()).toEqual([])
})

test('the side sheet of startup names meets the companies already there', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(20 * 60_000)
  await upload(
    page,
    sim.url,
    { name: 'startups-to-watch.csv', csv: fund.namesCsv },
    'Companies',
  )
  await mapColumn(page, 'A · Startup', /^Name/)
  // Its sectors are the same hand-typed labels; folding them is the
  // companies pass again, so this pass leaves them out.
  await mapColumn(page, 'B · Sector', /^Skip/)
  const plan = await commit(page, sim.db)
  await sim.settle()
  // What the sheet did to the companies already here. A name the workspace
  // holds, typed exactly, should not become a second company; this counts
  // how many did, and how many pairs the duplicate scan then offers.
  const exact = fund.names.filter(
    (row) => row.alreadyADeal && fund.deals.some((d) => d.company === row.name),
  ).length
  const after = await sim.db(async (client) => ({
    twins:
      (
        await client.query<{ n: number }>(
          `select count(*)::int as n from (
             select canonical_name from entity
              where kind = 'company' and merged_into_id is null
              group by canonical_name having count(*) > 1) t`,
        )
      ).rows.at(0)?.n ?? 0,
    candidates:
      (
        await client.query<{ n: number }>(
          'select count(*)::int as n from duplicate_candidate',
        )
      ).rows.at(0)?.n ?? 0,
  }))
  console.log(
    `[fund] names plan: ${plan} for ${fund.names.length} rows; ${exact} rows name a company already here exactly, ${after.twins} names now belong to two companies, ${after.candidates} duplicate pairs offered`,
  )
  expect(await sim.failedRuns()).toEqual([])
})
