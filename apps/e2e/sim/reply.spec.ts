import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

const SUBJECT = 'Malwaforge — pilot results and next round'
const REPLY =
  'Thanks Nandini. Thursday at four works; please bring the furnace data.'

/**
 * The way out, not only the way in. A founder writes, the owner replies from
 * the company's record, the mailbox sends it, and the next sync brings the
 * sent reply back onto the same thread: one conversation, both directions.
 */
test('a reply from the record is sent by the mailbox and joins its thread', async ({
  sim,
  simPage: page,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-malwaforge-1',
        threadId: 't-malwaforge-1',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'malwaforge-1@mail.malwaforge.example',
        from: 'Nandini Bhatt <nandini@malwaforge.example>',
        to: [SIM_OWNER.email],
        subject: SUBJECT,
        body: 'Hi Arjun, the pilot furnace ran for six weeks. Could we meet Thursday to go through the results?',
      },
    },
  ])
  await sim.run('plugin.gmail.sync')
  const company = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select id from entity where kind = 'company' and canonical_name = 'Malwaforge'`,
        )
      ).rows.at(0)?.id,
  )
  expect(company, 'the company').toBeDefined()

  const openThread = async () => {
    await page.goto(`${sim.url}/companies/${company}?tab=interactions`)
    await page
      .locator('li[data-thread]', { hasText: SUBJECT })
      .getByText(SUBJECT)
      .click()
    return page.getByRole('dialog')
  }

  const thread = await openThread()
  await thread.getByRole('button', { name: 'Reply', exact: true }).click()
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(REPLY)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await sim.settle()

  // The mailbox keeps a copy of what it sent; the sync that follows is how
  // the reply reaches the record, as a reply sent from anywhere else would.
  await sim.run('plugin.gmail.sync')
  const sent = await sim.db(
    async (client) =>
      (
        await client.query<{ sender: string; recipient: string }>(
          `select meta ->> 'from' as sender, meta -> 'to' ->> 0 as recipient
             from interaction
            where kind = 'email' and meta -> 'labels' ? 'Sent'
              and meta ->> 'snippet' like 'Thanks Nandini%'`,
        )
      ).rows,
  )
  expect(sent).toEqual([
    { sender: SIM_OWNER.email, recipient: 'nandini@malwaforge.example' },
  ])

  // One conversation on the record, both directions.
  const after = await openThread()
  await expect(after).toContainText('2 messages')
  // The founder's message is folded above the reply: its first words, or
  // its summary when the workspace has a model.
  await expect(after).toContainText('Nandini Bhatt → you')
  // A sent message is drawn as the HTML it went out as, in a frame of its own.
  await expect(after.frameLocator('iframe').getByText(REPLY)).toBeVisible()
  await expect(
    page.locator('li[data-thread]', { hasText: SUBJECT }),
  ).toHaveCount(1)
  expect(await sim.failedRuns()).toEqual([])
})
