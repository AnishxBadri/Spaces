import type { Page } from '@playwright/test'
import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'
import { joinByInvite } from '../harness/team.ts'

const TEAMMATE = {
  name: 'Priya Nambiar',
  email: 'priya@northlight.example',
  password: 'northlight simulation',
}
const SUBJECT = 'Vayusense — seed round, confidential terms'
const SECRET = 'convertible at a nine million cap'

/**
 * Synced mail between two people. The thread on a record is the workspace's:
 * that it happened, when, between whom. What it says is its mailbox owner's
 * until they open their mail to the workspace, in the record and in search.
 */
test('a teammate sees that an email exists, never what it says', async ({
  sim,
  simPage: owner,
  browser,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-vayusense-1',
        threadId: 't-vayusense-1',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'vayusense-1@mail.vayusense.example',
        from: 'Irfan Sethi <irfan@vayusense.example>',
        to: [SIM_OWNER.email],
        subject: SUBJECT,
        body: `Hi Arjun, between us for now: the note is ${SECRET}. Irfan`,
      },
    },
  ])
  await sim.run('plugin.gmail.sync')
  const company = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select id from entity where kind = 'company' and canonical_name = 'Vayusense'`,
        )
      ).rows.at(0)?.id,
  )
  expect(company, 'the company').toBeDefined()

  const theirs = await joinByInvite({
    admin: owner,
    browser,
    url: sim.url,
    db: sim.db,
    who: TEAMMATE,
  })
  const teammate = await theirs.newPage()

  /** Open the thread from the company's Interactions, as either of them. */
  const openThread = async (page: Page) => {
    await page.goto(`${sim.url}/companies/${company}?tab=interactions`)
    await page
      .locator('li[data-thread]', { hasText: SUBJECT })
      .getByText(SUBJECT)
      .click()
    const window = page.getByRole('dialog')
    await expect(window.getByText('Irfan Sethi')).toBeVisible()
    return window
  }
  /** What the search palette's passages say for the secret's words. */
  const search = async (page: Page) => {
    await page.goto(`${sim.url}/today`)
    await page.getByRole('button', { name: /Search or jump to/ }).click()
    const palette = page.getByRole('dialog')
    await palette.getByRole('combobox').fill('nine million cap')
    return palette
  }

  // The owner reads their own mail, and their search finds its words.
  await expect(await openThread(owner)).toContainText(SECRET)
  await expect(await search(owner)).toContainText(SECRET)

  // The teammate sees the thread on the record, who wrote and to whom, and
  // that the body is the owner's. Search may answer with files the
  // workspace shares, never with this mail.
  const theirWindow = await openThread(teammate)
  await expect(theirWindow).toContainText(
    `Private to ${SIM_OWNER.name}’s mailbox`,
  )
  await expect(theirWindow).not.toContainText(SECRET)
  // Forwarding gives the teammate the headers and none of the words, and
  // nothing leaves from a mailbox that is not theirs.
  await theirWindow.getByRole('button', { name: 'Reply', exact: true }).click()
  await theirWindow.getByText('Forward', { exact: true }).click()
  const forwarded = theirWindow.getByRole('textbox', {
    name: 'Message',
    exact: true,
  })
  await expect(forwarded).toHaveValue(/Forwarded message/)
  await expect(forwarded).not.toHaveValue(/nine million/)
  await theirWindow.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(theirWindow.getByText('Connect Gmail to send')).toBeVisible()
  await expect(
    theirWindow.getByRole('button', { name: 'Send', exact: true }),
  ).toHaveCount(0)

  const theirSearch = await search(teammate)
  await expect(theirSearch.getByText(/Nothing found|Passages/)).toBeVisible()
  await expect(theirSearch).not.toContainText(SECRET)
  await expect(theirSearch).not.toContainText(SUBJECT)

  // The owner opens their mail to the workspace, and now the teammate reads.
  await owner.goto(`${sim.url}/companies/${company}?tab=interactions`)
  await owner
    .getByRole('switch', { name: 'My emails visible to the workspace' })
    .click()
  await sim.settle()
  await expect(await openThread(teammate)).toContainText(SECRET)
  await theirs.close()
})
