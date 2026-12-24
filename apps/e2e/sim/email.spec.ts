import { SIM_OWNER, textPdf } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

/**
 * Mail arriving, end to end: a founder nobody has met writes to the owner's
 * mailbox with a deck attached. The fake Gmail holds the message, the real
 * Gmail plugin syncs it on its queue, and the app is read after: the company
 * and the person exist, the email stands on the company's Interactions, and
 * the deck's words were read out of the file fetched back from the mailbox.
 */

const SUBJECT = 'Helioforge — seed deck'
const DECK = 'Helioforge seed deck.pdf'

test('an email from a new founder makes the company and the person, and stands on the record', async ({
  sim,
  simPage,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-helioforge-1',
        threadId: 't-helioforge-1',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'helioforge-1@mail.helioforge.example',
        from: 'Meera Nair <meera@helioforge.example>',
        to: [SIM_OWNER.email],
        subject: SUBJECT,
        body: 'Hi Arjun, we build solid-state heat batteries for steel plants. Deck attached; could we find thirty minutes next week?',
        attachments: [
          {
            filename: DECK,
            mime: 'application/pdf',
            content: textPdf([
              'Helioforge',
              'Solid-state heat batteries for steel plants',
              'Raising a 2.5M seed round',
            ]),
          },
        ],
      },
    },
  ])
  await sim.run('plugin.gmail.sync')

  const found = await sim.db(async (client) => ({
    company: (
      await client.query<{ id: string }>(
        `select id from entity where kind = 'company' and canonical_name = 'Helioforge'`,
      )
    ).rows.at(0),
    people: (
      await client.query<{ canonical_name: string }>(
        `select canonical_name from entity where kind = 'person'`,
      )
    ).rows.map((r) => r.canonical_name),
    deck: (
      await client.query<{
        extraction_status: string
        extracted_text: string | null
        visibility: string
      }>(
        `select extraction_status::text as extraction_status, extracted_text,
                visibility::text as visibility
           from document where filename = $1`,
        [DECK],
      )
    ).rows.at(0),
  }))

  // A work address makes the person and a company named after the domain.
  expect(found.company, 'the company').toBeDefined()
  expect(found.people).toContain('Meera Nair')
  // The file was fetched back from the mailbox and read; it stays the
  // mailbox owner's until they share it.
  expect(found.deck?.extraction_status).toBe('done')
  expect(found.deck?.extracted_text).toContain(
    'heat batteries for steel plants',
  )
  expect(found.deck?.visibility).toBe('private')

  await simPage.goto(
    `${sim.url}/companies/${found.company?.id}?tab=interactions`,
  )
  await expect(
    simPage.locator('li[data-thread]', { hasText: SUBJECT }),
  ).toBeVisible()
})
