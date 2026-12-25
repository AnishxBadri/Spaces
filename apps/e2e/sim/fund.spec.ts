import type { Page } from '@playwright/test'
import type { Client } from 'pg'
import { expect, test } from '../harness/fixtures.ts'
import {
  FUND_MEMBERS,
  FUND_SPACES,
  FUND_STAGE_IN_APP,
} from '../harness/fund.ts'
import { northlight } from '../harness/northlight.ts'
import { storyExport } from '../harness/story.ts'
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

const story = northlight()
const fund = story.fund

test.describe.configure({ mode: 'serial' })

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

/** Give one column of the mapping step its target. */
async function mapColumn(page: Page, column: string, target: RegExp) {
  const picker = page.getByLabel(`Map column ${column}`)
  await picker.click()
  await page.getByRole('option', { name: target }).first().click()
  await expect(picker).toContainText(target)
}

/** Open a column's picker, press one of its settings, and close it again. */
async function columnSetting(
  page: Page,
  column: string,
  setting: (page: Page) => Promise<void>,
) {
  await page.getByLabel(`Map column ${column}`).click()
  await setting(page)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('listbox')).toHaveCount(0)
}

/**
 * In a mapping-step panel, give each named value its pick: `region` is the
 * panel, `combobox` the picker's name for a value. A value already reading
 * as its pick, or not in the panel, is left alone. Returns the picks made.
 */
async function pickEach(
  page: Page,
  region: string,
  picks: ReadonlyMap<string, string>,
  combobox: (value: string) => string | RegExp,
): Promise<number> {
  const panel = page.getByRole('region', { name: region })
  await panel.waitFor()
  let made = 0
  for (const [value, pick] of picks) {
    const picker = panel.getByRole('combobox', {
      name: combobox(value),
      exact: true,
    })
    if ((await picker.count()) === 0) continue
    if ((await picker.innerText()).trim() === pick) continue
    // The last picker's list fades out after its choice. Wait for it to be
    // gone, or this click can land in that list and choose for the wrong
    // value.
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await picker.click()
    await page
      .getByRole('listbox')
      .getByRole('option', { name: pick, exact: true })
      .click()
    await expect(picker).toHaveText(pick)
    made++
  }
  return made
}

/** From the mapping step: plan, commit, and wait until the rows are written. */
async function commit(
  page: Page,
  db: <T>(run: (client: Client) => Promise<T>) => Promise<T>,
  heading?: string,
) {
  await page.getByRole('button', { name: 'Continue' }).click()
  const button = page.getByRole('button', { name: /^Commit .* rows$/ })
  await button.waitFor({ timeout: 300_000 })
  if (heading !== undefined)
    await expect(
      page.getByRole('heading', { name: heading, exact: true }),
    ).toBeVisible()
  const plan = await page.getByRole('heading', { level: 1 }).innerText()
  await button.click()
  await committed(db)
  return plan
}

/** The old tool's sources, as the app's options name them. */
const SOURCE_IN_APP: ReadonlyMap<string, string> = new Map([
  ['Proprietary', 'Outbound'],
  ['Incubator', 'Referral'],
  ['IB', 'Referral'],
  ['VC', 'Referral'],
  ['Event', 'Event'],
])

test('the old export goes in once, as deals on their companies and founders', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(45 * 60_000)
  // Other journeys in this workspace have made companies of their own.
  const count = (kind: string) =>
    sim.db(
      async (client) =>
        (
          await client.query<{ n: number }>(
            `select count(*)::int as n from entity
              where kind = $1 and merged_into_id is null`,
            [kind],
          )
        ).rows.at(0)?.n ?? 0,
    )
  const before = await count('company')
  await upload(
    page,
    sim.url,
    { name: 'northlight-deals.csv', csv: storyExport(story) },
    'Deals',
  )

  // The wizard reads Stage, Source and Industry itself.
  await expect(page.getByLabel('Map column D · Stage')).toContainText('Stage')
  await expect(page.getByLabel('Map column F · Source')).toContainText('Source')
  await expect(page.getByLabel('Map column G · Industry')).toContainText(
    'Spaces',
  )
  // The row's company and founder are the deal's references, and the
  // columns beside them are their fields. No column names the deal: it
  // takes its company's name.
  await mapColumn(page, 'A · Company Name', /^Company/)
  await columnSetting(page, 'A · Company Name', (p) =>
    p.getByRole('checkbox', { name: 'Create missing companies' }).click(),
  )
  await mapColumn(page, 'B · Website', /^Company › Domain/)
  await mapColumn(page, 'C · Description', /^Company › Description/)
  await mapColumn(page, 'J · Founder Name', /^People/)
  await columnSetting(page, 'J · Founder Name', (p) =>
    p.getByRole('checkbox', { name: 'Create missing people' }).click(),
  )
  await mapColumn(page, 'K · Founder Email', /^People › Email/)
  await mapColumn(page, 'E · Champion', /^Owner/)
  await mapColumn(page, 'M · Reason', /^Close reason/)
  await mapColumn(page, 'L · Closed At', /^Close date/)
  await columnSetting(page, 'L · Closed At', (p) =>
    p.getByRole('radio', { name: 'Day first' }).click(),
  )
  // The day the old tool made each deal is the day its records are born.
  await mapColumn(page, 'H · Created At', /^Created/)
  await columnSetting(page, 'H · Created At', (p) =>
    p.getByRole('radio', { name: 'Day first' }).click(),
  )

  // Each label the old tool held takes the space it belongs in. A label
  // spelled as a space is already there; every other one is a pick.
  const wanted = new Map<string, string>()
  for (const deal of fund.deals)
    for (const label of deal.labels) {
      const space = FUND_SPACES.find((s) => s.labels.includes(label))
      if (space !== undefined) wanted.set(label.toLowerCase(), space.name)
    }
  // The labels a space takes are ticked together and filed with one pick.
  const panel = page.getByRole('region', { name: 'Labels in G · Industry' })
  await panel.waitFor()
  const bySpace = new Map<string, Array<string>>()
  for (const [label, space] of wanted) {
    const picker = panel.getByRole('combobox', {
      name: new RegExp(`^Space for ${escaped(label)}$`, 'i'),
    })
    if ((await picker.innerText()).trim() === space) continue
    bySpace.set(space, [...(bySpace.get(space) ?? []), label])
  }
  let ticked = 0
  for (const [space, labels] of bySpace) {
    for (const label of labels) {
      await panel
        .getByRole('checkbox', {
          name: new RegExp(`^Tick ${escaped(label)}$`, 'i'),
        })
        .check()
      ticked++
    }
    const bar = panel.getByRole('combobox', {
      name: 'Space for the ticked labels',
    })
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await bar.click()
    await page
      .getByRole('listbox')
      .getByRole('option', { name: space, exact: true })
      .click()
    await expect(bar).toHaveCount(0)
    for (const label of labels)
      await expect(
        panel.getByRole('combobox', {
          name: new RegExp(`^Space for ${escaped(label)}$`, 'i'),
        }),
      ).toHaveText(space)
  }
  console.log(
    `[fund] ${wanted.size} labels: ${ticked} ticked and filed in ${bySpace.size} picks, ${wanted.size - ticked} fitted by name`,
  )
  // The old tool's stages and sources: one spelled as an app option but for
  // case, spaces or punctuation reads by itself; each other one is a pick.
  const stagePicks = await pickEach(
    page,
    'Values in D · Stage',
    new Map([...FUND_STAGE_IN_APP].map(([old, app]) => [old, app.label])),
    (old) => `Option for ${old}`,
  )
  const sourcePicks = await pickEach(
    page,
    'Values in F · Source',
    SOURCE_IN_APP,
    (old) => `Option for ${old}`,
  )
  console.log(
    `[fund] ${FUND_STAGE_IN_APP.size} old stages: ${stagePicks} picked by hand; ${SOURCE_IN_APP.size} old sources: ${sourcePicks}`,
  )

  // The plan: every row a new deal on a new company, every founder new.
  const n = (value: number) => value.toLocaleString('en-US')
  const started = Date.now()
  const plan = await commit(
    page,
    sim.db,
    `${n(fund.deals.length)} deals create · ${n(fund.deals.length)} companies create · ${n(fund.expected.founders)} people create.`,
  )
  await sim.settle()
  console.log(`[fund] plan: ${plan} · settled in ${Date.now() - started}ms`)

  const names = fund.deals.map((d) => d.company)
  const founderEmails = fund.deals.flatMap((d) =>
    d.founder === null ? [] : [d.founder.email],
  )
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
    deals: (
      await client.query<{
        deal: string
        company: string | null
        reason: string | null
      }>(
        `select d.canonical_name as deal, c.canonical_name as company,
                d.values->>'close_reason' as reason
           from entity d
           left join entity c on c.id::text = d.values->>'company'
          where d.kind = 'deal' and d.merged_into_id is null
            and d.canonical_name = any($1)`,
        [names],
      )
    ).rows,
    founders: new Map(
      (
        await client.query<{ email: string; company: string | null }>(
          `select m.email, c.canonical_name as company
             from entity p
            cross join lateral jsonb_array_elements_text(
              coalesce(p.values -> 'emails', '[]'::jsonb)) as m(email)
             left join entity c on c.id::text = p.values -> 'companies' ->> 0
            where p.kind = 'person' and p.merged_into_id is null
              and m.email = any($1)`,
          [founderEmails],
        )
      ).rows.map((row) => [row.email, row.company]),
    ),
  }))

  // What the old tool held is what the app now holds: every company once,
  // each space holding the companies whose labels fold into it.
  expect((await count('company')) - before).toBe(fund.deals.length)
  for (const [space, total] of fund.expected.bySpace)
    expect(held.bySpace.get(space), space).toBe(total)
  console.log('[fund] deals by stage', [...held.byStage])
  for (const [stage, total] of fund.expected.byAppStage)
    expect(held.byStage.get(stage), stage).toBe(total)
  // The Champion column names the owners. One name is that member. A deal
  // naming two skips the cell, because the field takes one member, and
  // takes the owner's default: the admin, who ran the import.
  for (const [email, total] of fund.expected.byOwner)
    expect(held.byOwner.get(email), email).toBe(total)

  // Each deal sits on its company, named for it, with the story's reason.
  expect(held.deals).toHaveLength(fund.deals.length)
  expect(held.deals.filter((d) => d.company !== d.deal)).toEqual([])
  const reasons = new Map(held.deals.map((d) => [d.deal, d.reason]))
  const wrongReasons = story.deals.filter(
    (d) => (reasons.get(d.deal.company) ?? null) !== d.closeReason,
  )
  expect(wrongReasons.map((d) => d.deal.company)).toEqual([])
  // Each founder is one person, at their company.
  expect(held.founders.size).toBe(fund.expected.founders)
  const misplaced = fund.deals.filter(
    (d) =>
      d.founder !== null && held.founders.get(d.founder.email) !== d.company,
  )
  expect(misplaced.map((d) => d.company)).toEqual([])

  // Each deal, its company and its founder were born on the export's day,
  // and the deal's time in its stage runs from there, not from today.
  const born = await sim.db(async (client) => ({
    deals: (
      await client.query<{
        name: string
        deal: string
        company: string
        stage: string
      }>(
        `select d.canonical_name as name,
                (d.created_at at time zone 'UTC')::date::text as deal,
                (c.created_at at time zone 'UTC')::date::text as company,
                (select (max(e.at) at time zone 'UTC')::date::text
                   from attribute_event e
                  where e.entity_id = d.id and e.attr_slug = 'stage') as stage
           from entity d
           join entity c on c.id::text = d.values->>'company'
          where d.kind = 'deal' and d.merged_into_id is null
            and d.canonical_name = any($1)`,
        [names],
      )
    ).rows,
    founders: new Map(
      (
        await client.query<{ email: string; day: string }>(
          `select m.email, (p.created_at at time zone 'UTC')::date::text as day
             from entity p
            cross join lateral jsonb_array_elements_text(
              coalesce(p.values -> 'emails', '[]'::jsonb)) as m(email)
            where p.kind = 'person' and p.merged_into_id is null
              and m.email = any($1)`,
          [founderEmails],
        )
      ).rows.map((row) => [row.email, row.day]),
    ),
  }))
  const madeOn = new Map(fund.deals.map((d) => [d.company, d.createdIso]))
  const today = new Date().toISOString().slice(0, 10)
  const misdated = born.deals.filter((d) => {
    const day = madeOn.get(d.name)
    return d.deal !== day || d.company !== day || d.stage !== day
  })
  expect(born.deals).toHaveLength(fund.deals.length)
  expect(misdated.map((d) => d.name)).toEqual([])
  const misdatedFounders = fund.deals.filter(
    (d) =>
      d.founder !== null && born.founders.get(d.founder.email) !== d.createdIso,
  )
  expect(misdatedFounders.map((d) => d.company)).toEqual([])
  const inStageToday = born.deals.filter((d) => d.stage === today).length
  console.log(
    `[fund] born on the export's day: ${born.deals.length} deals and their companies, ${born.founders.size} founders; ${inStageToday} deals entered their stage today, as the export says`,
  )
  expect(inStageToday).toBe(
    fund.deals.filter((d) => d.createdIso === today).length,
  )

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

/** A name as the import matches it: case and spacing aside, nothing else. */
const nameKey = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase()

test('the side sheet of startup names meets the companies already there', async ({
  sim,
  simPage: page,
}) => {
  test.setTimeout(20 * 60_000)
  // Names held by more than one company, as the import matches a name.
  const twinned = () =>
    sim.db(async (client) => ({
      byKey: new Set(
        (
          await client.query<{ key: string }>(
            `select lower(btrim(regexp_replace(canonical_name, '\\s+', ' ', 'g'))) as key
               from entity where kind = 'company' and merged_into_id is null
              group by 1 having count(*) > 1`,
          )
        ).rows.map((row) => row.key),
      ),
      exact:
        (
          await client.query<{ n: number }>(
            `select count(*)::int as n from (
               select canonical_name from entity
                where kind = 'company' and merged_into_id is null
                group by canonical_name having count(*) > 1) t`,
          )
        ).rows.at(0)?.n ?? 0,
    }))
  const before = await twinned()
  await upload(
    page,
    sim.url,
    { name: 'startups-to-watch.csv', csv: fund.namesCsv },
    'Companies',
  )
  await mapColumn(page, 'A · Startup', /^Name/)
  // Its sectors are the same hand-typed labels; folding them is the
  // export's pass again, so this pass leaves them out.
  await mapColumn(page, 'B · Sector', /^Skip/)

  // A row naming a company already here, but for case and spacing, attaches
  // to it; a name retyped with a suffix or another word is a new company.
  const companyKeys = new Set(fund.deals.map((d) => nameKey(d.company)))
  const exact = fund.names.flatMap((row, i) =>
    companyKeys.has(nameKey(row.name)) ? [i + 1] : [],
  )
  const overruled = exact.at(0)
  const restored = exact.at(1)
  if (overruled === undefined || restored === undefined)
    throw new Error('[fund] the side sheet names fewer than two companies')
  const n = (value: number) => value.toLocaleString('en-US')
  const rows = fund.names.length
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(
    page.getByRole('heading', {
      name: `${n(rows - exact.length)} create · ${n(exact.length)} attach.`,
      exact: true,
    }),
  ).toBeVisible({ timeout: 300_000 })

  // One of them is somebody else's company of that name: it creates. A
  // second is overruled and then given back its match.
  await page.getByRole('link', { name: 'attach', exact: true }).click()
  await page
    .getByRole('button', { name: `Create row ${overruled} instead` })
    .click()
  await page
    .getByRole('button', { name: `Create row ${restored} instead` })
    .click()
  await page.getByRole('link', { name: 'create', exact: true }).click()
  await page
    .getByRole('button', { name: new RegExp(`^Attach row ${restored} to `) })
    .click()
  await expect(
    page.getByRole('heading', {
      name: `${n(rows - exact.length + 1)} create · ${n(exact.length - 1)} attach.`,
      exact: true,
    }),
  ).toBeVisible()
  const plan = await page.getByRole('heading', { level: 1 }).innerText()
  await page.getByRole('button', { name: /^Commit .* rows$/ }).click()
  await committed(sim.db)
  await sim.settle()

  const landed = await sim.db(
    async (client) =>
      (
        await client.query<{
          row: number
          verdict: string
          name: string
          created: boolean
        }>(
          `select r.row_num as row, r.verdict, e.canonical_name as name,
                e.created_at >= b.created_at as created
           from import_row r
           join import_batch b on b.id = r.batch_id
           join entity e on e.id = r.entity_id
          where r.batch_id = (select id from import_batch order by created_at desc limit 1)
          order by r.row_num`,
        )
      ).rows,
  )
  const byRow = new Map(landed.map((row) => [row.row, row]))
  // Every exact row but the overruled one landed on the company already here.
  const attached = exact.filter((row) => row !== overruled)
  expect(
    attached.filter((row) => {
      const got = byRow.get(row)
      return (
        got?.verdict !== 'attach' ||
        got.created ||
        nameKey(got.name) !== nameKey(fund.names[row - 1].name)
      )
    }),
  ).toEqual([])
  expect(byRow.get(overruled)).toMatchObject({
    verdict: 'create',
    created: true,
  })

  // No name belongs to two companies that did not before, but the one
  // overruled and a name the sheet itself typed twice that is no company's.
  const after = await twinned()
  const typed = new Map<string, number>()
  for (const row of fund.names)
    if (!companyKeys.has(nameKey(row.name)))
      typed.set(nameKey(row.name), (typed.get(nameKey(row.name)) ?? 0) + 1)
  const expected = new Set([
    nameKey(fund.names[overruled - 1].name),
    ...[...typed].flatMap(([key, count]) => (count > 1 ? [key] : [])),
  ])
  const fresh = [...after.byKey].filter((key) => !before.byKey.has(key))
  expect(fresh.sort()).toEqual([...expected].sort())
  const candidates = await sim.db(
    async (client) =>
      (
        await client.query<{ n: number }>(
          'select count(*)::int as n from duplicate_candidate',
        )
      ).rows.at(0)?.n ?? 0,
  )
  console.log(
    `[fund] names plan: ${plan} for ${rows} rows; ${exact.length} rows name a company already here exactly and ${attached.length} attached, ${after.exact} names now belong to two companies (${fresh.length} new by the import's match), ${candidates} duplicate pairs offered`,
  )
  expect(await sim.failedRuns()).toEqual([])
})
