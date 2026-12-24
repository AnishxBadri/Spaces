import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

/**
 * Enrich, end to end: Apollo is switched on under Settings › Enrichment, the
 * world says what Apollo knows about one company, and the owner presses
 * Enrich on its page. The real Apollo plugin asks the fake, the values land
 * on the record with one credit spent, and a second press inside the re-use
 * window spends nothing.
 */

const DOMAIN = 'quillon.example'
const DESCRIPTION = 'Indium phosphide lasers for co-packaged optics.'

/** Apollo's answer for a company, in the shape of its recorded fixture. */
function apolloOrganization(fields: Record<string, unknown>): unknown {
  const fixture: unknown = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          '../../../plugins/apollo/fixtures/organization.json',
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  )
  const organization: unknown =
    typeof fixture === 'object' && fixture !== null
      ? Reflect.get(fixture, 'organization')
      : null
  if (typeof organization !== 'object' || organization === null)
    throw new Error('the Apollo fixture holds no organization')
  return { organization: { ...organization, ...fields } }
}

test('Enrich asks Apollo, fills the record and spends one credit, once', async ({
  sim,
  simPage,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-quillon-1',
        threadId: 't-quillon-1',
        labelIds: ['INBOX'],
        messageId: 'quillon-1@mail.quillon.example',
        from: 'Lena Okafor <lena@quillon.example>',
        to: [SIM_OWNER.email],
        subject: 'Quillon — introduction',
        body: 'Hi Arjun, a short note to introduce Quillon ahead of the photonics summit.',
      },
    },
    {
      provider: 'http',
      op: 'answer',
      plugin: 'apollo',
      method: 'POST',
      url: `https://api.apollo.io/api/v1/organizations/enrich?domain=${DOMAIN}`,
      json: apolloOrganization({
        id: 'org_quillon',
        name: 'Quillon Photonics',
        primary_domain: DOMAIN,
        website_url: `http://www.${DOMAIN}`,
        linkedin_url: 'http://www.linkedin.com/company/quillon-photonics',
        founded_year: 2021,
        short_description: DESCRIPTION,
        seo_description: DESCRIPTION,
        city: 'Eindhoven',
        country: 'Netherlands',
        latest_funding_stage: 'Seed',
      }),
    },
  ])
  await sim.run('plugin.gmail.sync')

  // A source is asked once it has its key: Configure leads to the plugin's
  // page, where the key is pasted as an operator would paste it.
  await simPage.goto(`${sim.url}/settings/enrichment`)
  await simPage.getByRole('link', { name: /Configure/ }).click()
  await simPage.locator('input[type="password"]').first().fill('sim-apollo-key')
  await simPage.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(simPage.getByText(/saved · reloading/)).toBeVisible()
  await simPage.goto(`${sim.url}/settings/enrichment`)
  await expect(
    simPage.getByRole('switch', { name: 'Ask Apollo' }),
  ).toBeChecked()

  const company = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select id from entity where kind = 'company' and canonical_name = 'Quillon'`,
        )
      ).rows.at(0)?.id,
  )
  expect(company, 'the company').toBeDefined()

  const state = () =>
    sim.db(async (client) => ({
      values: (
        await client.query<{ values: Record<string, unknown> }>(
          `select "values" from entity where id = $1`,
          [company],
        )
      ).rows.at(0)?.values,
      credits:
        (
          await client.query<{ n: number }>(
            `select coalesce(sum(credits_used), 0)::int as n from enrichment_record`,
          )
        ).rows.at(0)?.n ?? 0,
    }))

  await simPage.goto(`${sim.url}/companies/${company}`)
  await simPage.getByRole('button', { name: 'Enrich', exact: true }).click()
  await sim.settle()

  const first = await state()
  expect(first.values).toMatchObject({
    description: DESCRIPTION,
    founded_year: 2021,
    location: 'Eindhoven, Netherlands',
    funding_stage: 'seed',
  })
  expect(first.credits).toBe(1)

  await simPage.reload()
  await expect(simPage.getByText(DESCRIPTION).first()).toBeVisible()

  // Inside the re-use window a second press asks Apollo nothing.
  await simPage.getByRole('button', { name: 'Enrich', exact: true }).click()
  await sim.settle()
  expect((await state()).credits).toBe(1)
  expect(await sim.failedRuns()).toEqual([])
})
