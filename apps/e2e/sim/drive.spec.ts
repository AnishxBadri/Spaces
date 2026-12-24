import { SIM_OWNER, textPdf } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

/**
 * Linking Drive, end to end. The owner links a folder of the fake Drive to a
 * company through the app's own folder list (which stands in for Google's
 * picker under the fake switch). The real Drive plugin binds and syncs it,
 * subfolder included, and each file's words are read. Then the Drive
 * changes — a file added, one renamed, one deleted — and the change poll
 * brings each change onto the record.
 */

const FOLDER = 'Brightloom data room'

test('a Drive folder linked to a company brings its files, and follows them', async ({
  sim,
  simPage,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-brightloom-1',
        threadId: 't-brightloom-1',
        labelIds: ['INBOX'],
        messageId: 'brightloom-1@mail.brightloom.example',
        from: 'Tomas Reyes <tomas@brightloom.example>',
        to: [SIM_OWNER.email],
        subject: 'Brightloom — data room',
        body: 'Hi Arjun, the data room is shared with you in Drive.',
      },
    },
    {
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'folder',
        id: 'fld-brightloom',
        name: FOLDER,
        parentId: 'root',
      },
    },
    {
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'file',
        id: 'file-brightloom-deck',
        name: 'Brightloom deck.pdf',
        parentId: 'fld-brightloom',
        mime: 'application/pdf',
        content: textPdf([
          'Brightloom',
          'Recycled carbon fibre for wind blades',
        ]),
      },
    },
    {
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'folder',
        id: 'fld-brightloom-legal',
        name: 'Legal',
        parentId: 'fld-brightloom',
      },
    },
    {
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'file',
        id: 'file-brightloom-terms',
        name: 'Term sheet draft.pdf',
        parentId: 'fld-brightloom-legal',
        mime: 'application/pdf',
        content: textPdf([
          'Brightloom term sheet draft',
          'Pre-money to be agreed',
        ]),
      },
    },
  ])
  await sim.run('plugin.gmail.sync')

  const company = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select id from entity where kind = 'company' and canonical_name = 'Brightloom'`,
        )
      ).rows.at(0)?.id,
  )
  expect(company, 'the company').toBeDefined()

  await simPage.goto(`${sim.url}/companies/${company}?tab=files`)
  await simPage.getByRole('button', { name: /adding files/ }).click()
  await simPage.getByRole('menuitem', { name: 'Link a folder…' }).click()
  await simPage.getByRole('checkbox', { name: `Pick ${FOLDER}` }).click()
  await simPage.getByRole('button', { name: 'Choose', exact: true }).click()
  await simPage
    .getByRole('button', { name: 'Link folder', exact: true })
    .click()
  await expect(
    simPage.getByRole('button', { name: 'Link folder', exact: true }),
  ).toHaveCount(0)
  await sim.settle()

  const docs = () =>
    sim.db(
      async (client) =>
        (
          await client.query<{
            filename: string
            extraction: string
            path: string | null
            status: string | null
            visibility: string
          }>(
            `select filename, extraction_status::text as extraction, source_path as path,
                    external_status::text as status, visibility::text as visibility
               from document where binding_id is not null order by filename`,
          )
        ).rows,
    )
  // Both files, the one in the subfolder too, read and shared with the
  // workspace: a linked folder is the fund's archive, not one person's.
  expect(await docs()).toEqual([
    {
      filename: 'Brightloom deck.pdf',
      extraction: 'done',
      path: 'My Drive / Brightloom data room',
      status: 'linked',
      visibility: 'shared',
    },
    {
      filename: 'Term sheet draft.pdf',
      extraction: 'done',
      path: 'My Drive / Brightloom data room / Legal',
      status: 'linked',
      visibility: 'shared',
    },
  ])

  // The change poll asks only about a link it has not asked about for ten
  // minutes. Until the run has a clock to move, the link is aged instead.
  const pollDue = async () => {
    await sim.db((client) =>
      client.query(
        `update storage_binding set last_synced_at = last_synced_at - interval '11 minutes'`,
      ),
    )
    await sim.run('storage.poll')
  }

  sim.world([
    {
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'file',
        id: 'file-brightloom-model',
        name: 'Brightloom financial model.pdf',
        parentId: 'fld-brightloom',
        mime: 'application/pdf',
        content: textPdf([
          'Brightloom financial model',
          'Gross margin 41 percent',
        ]),
      },
    },
    {
      provider: 'drive',
      op: 'rename',
      id: 'file-brightloom-deck',
      name: 'Brightloom deck v2.pdf',
    },
  ])
  await pollDue()
  expect((await docs()).map((d) => d.filename)).toEqual([
    'Brightloom deck v2.pdf',
    'Brightloom financial model.pdf',
    'Term sheet draft.pdf',
  ])

  sim.world([{ provider: 'drive', op: 'remove', id: 'file-brightloom-terms' }])
  await pollDue()
  // A file deleted in Drive keeps its row and says it is gone.
  expect(
    (await docs()).find((d) => d.filename === 'Term sheet draft.pdf')?.status,
  ).toBe('gone')
  expect(await sim.failedRuns()).toEqual([])

  await simPage.reload()
  await expect(simPage.getByText('Brightloom deck v2.pdf')).toBeVisible()
  await expect(
    simPage.getByText('Brightloom financial model.pdf'),
  ).toBeVisible()
})
