import { SIM_OWNER, textPdf } from '../harness/sim.ts'
import { SIM_MODEL_DIMS } from '../harness/sim-model.ts'
import type { ModelRequest } from '../harness/sim-model.ts'
import { expect, test } from '../harness/fixtures.ts'

/**
 * AI, end to end: the owner gives the workspace a model and an embedding
 * model in Settings, both pointed at the stand-in model server, then a
 * founder's email with a deck arrives. The real jobs call the stand-in over
 * HTTP: the email gets its summary, the deck's text is cut into chunks and
 * embedded, Cmd-K's Passages finds the deck by words only it holds, and Ask
 * answers through a tool call that reads the workspace. The stand-in's
 * request log is the proof that the app sent the words, not only that it
 * wrote the answers down.
 */

const SUBJECT = 'Tidecrest — seed deck'
const DECK = 'Tidecrest seed deck.pdf'
/** Words in the deck and nowhere else: the email body never says them. */
const DECK_WORDS = 'kelp cellulose'
const SUMMARY = 'Tidecrest asks for a first call about its seed round.'
const QUESTION = 'Which company in my inbox works with seaweed?'
const ANSWER = 'Tidecrest turns kelp cellulose into desalination membranes.'
/** A second file on the same email, so the vector lane has a choice to make. */
const TEAM = 'Tidecrest team.pdf'
const TEAM_WORDS = 'water utilities'
/** Words in the email's body and in neither file. */
const BODY_WORDS = 'would value a first call'
/**
 * A word nothing holds. Cmd-K's lexical lanes need every word of a query to
 * match, so a query carrying it can only be answered by the vector lane,
 * where the other words still pull their chunk nearest.
 */
const NOWHERE = 'marmalade'

/** The text a recorded request carries anywhere in its body. */
const bodyText = (request: ModelRequest): string => JSON.stringify(request.body)

test('a model and embeddings set up in Settings summarise, embed, find and answer', async ({
  sim,
  simPage,
}) => {
  const model = sim.model
  await model.reset()
  // Each rule is held to its job by a phrase of that job's own instructions,
  // so a structured call elsewhere (categories, a deck's fields) gets the
  // stand-in's schema-shaped default rather than a sentence it cannot parse.
  await model.setRules([
    {
      match: { system: 'Summarise the email', user: SUBJECT },
      reply: { text: SUMMARY },
    },
    {
      match: {
        system: 'You answer questions about the reader',
        user: QUESTION,
      },
      reply: {
        tool: { name: 'search_records', input: { query: DECK_WORDS } },
        then: ANSWER,
      },
    },
  ])

  // Models: an Anthropic key whose base URL is the stand-in, tested.
  await simPage.goto(`${sim.url}/settings/models`)
  await simPage.getByRole('button', { name: 'Set up Anthropic' }).click()
  await simPage
    .getByRole('textbox', { name: 'Anthropic API key' })
    .fill('sim-anthropic-key')
  await simPage
    .getByRole('textbox', { name: 'Anthropic base URL' })
    .fill(`${model.url}/v1`)
  await simPage.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(simPage.getByText(/Anthropic key saved/)).toBeVisible()
  const anthropic = simPage.locator('[data-provider="anthropic"]')
  await anthropic.getByRole('button', { name: 'Test', exact: true }).click()
  await expect(anthropic.getByText('works', { exact: true })).toBeVisible()

  // Ollama, keyless: its address is all the embedding provider borrows.
  await simPage.getByRole('button', { name: 'Set up Ollama' }).click()
  await simPage
    .getByRole('textbox', { name: 'Ollama base URL' })
    .fill(model.url)
  await simPage.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(simPage.getByText('Ollama saved')).toBeVisible()

  // Routing: the jobs this journey runs, everyday records to Anthropic.
  for (const lane of ['synthesize', 'classify', 'extract']) {
    await simPage
      .getByRole('combobox', { name: `${lane} lane, normal` })
      .click()
    await simPage.getByRole('option', { name: /^Anthropic/ }).click()
    await expect(
      simPage.getByRole('combobox', { name: `${lane} lane, normal` }),
    ).toHaveText(/Anthropic/)
  }

  // Search: Ollama's nomic-embed-text, tested at the pin's width, pinned.
  await simPage.goto(`${sim.url}/settings/search`)
  await simPage.getByRole('combobox', { name: 'Embedding provider' }).click()
  await simPage.getByRole('option', { name: 'Ollama', exact: true }).click()
  await simPage.getByRole('radio', { name: /nomic-embed-text/ }).click()
  await simPage.getByRole('button', { name: 'Test', exact: true }).click()
  await expect(simPage.getByText(`${SIM_MODEL_DIMS} dims`)).toBeVisible()
  await simPage.getByRole('button', { name: 'Pin', exact: true }).click()
  await expect(
    simPage.getByRole('button', { name: 'Pinned', exact: true }),
  ).toBeVisible()

  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-tidecrest-1',
        threadId: 't-tidecrest-1',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'tidecrest-1@mail.tidecrest.example',
        from: 'Odile Varga <odile@tidecrest.example>',
        to: [SIM_OWNER.email],
        subject: SUBJECT,
        body: 'Hi Arjun, our deck is attached. We are raising a seed round and would value a first call this month.',
        attachments: [
          {
            filename: DECK,
            mime: 'application/pdf',
            content: textPdf([
              'Tidecrest',
              'Desalination membranes spun from kelp cellulose',
              'Pilot plant running on the North Sea coast',
            ]),
          },
          {
            filename: TEAM,
            mime: 'application/pdf',
            content: textPdf([
              'The Tidecrest team',
              'Founders previously built billing software for water utilities',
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
        `select id from entity where kind = 'company' and canonical_name = 'Tidecrest'`,
      )
    ).rows.at(0),
    summary: (
      await client.query<{ summary: string | null }>(
        `select meta->>'summary' as summary from interaction
          where kind = 'email' and subject = $1`,
        [SUBJECT],
      )
    ).rows.at(0)?.summary,
    chunks: (
      await client.query<{
        text: string
        dims: number | null
        model: string | null
      }>(
        `select c.text, vector_dims(c.embedding) as dims,
                c.embedding_model as model
           from chunk c join document d on d.entity_id = c.entity_id
          where d.filename = $1 order by c.idx`,
        [DECK],
      )
    ).rows,
    body: (
      await client.query<{ dims: number | null; model: string | null }>(
        `select vector_dims(c.embedding) as dims, c.embedding_model as model
           from chunk c join interaction i on i.note_id = c.entity_id
          where i.kind = 'email' and i.subject = $1`,
        [SUBJECT],
      )
    ).rows,
  }))
  expect(found.company, 'the company').toBeDefined()

  // (a) The summary is the stand-in's answer to the summary rule.
  expect(found.summary).toBe(SUMMARY)

  // (b) The deck was cut into chunks, each embedded at the pinned width by
  // the pinned model.
  expect(found.chunks.length).toBeGreaterThan(0)
  expect(found.chunks.map((c) => c.text).join(' ')).toContain(DECK_WORDS)
  for (const chunk of found.chunks) {
    expect(chunk.dims).toBe(SIM_MODEL_DIMS)
    expect(chunk.model).toBe('nomic-embed-text')
  }

  // The email's own words were cut and embedded too, as a note's are.
  expect(found.body.length).toBeGreaterThan(0)
  for (const chunk of found.body) {
    expect(chunk.dims).toBe(SIM_MODEL_DIMS)
    expect(chunk.model).toBe('nomic-embed-text')
  }

  // The summary stands on the company's Interactions, under the subject.
  await simPage.goto(
    `${sim.url}/companies/${found.company?.id}?tab=interactions`,
  )
  await expect(
    simPage.locator('li[data-thread]', { hasText: SUBJECT }),
  ).toContainText(SUMMARY)

  // (c) Cmd-K's Passages: lexical note and file hits first, then the vector
  // lane's, which answers its nearest chunks whatever they are. With a word
  // nothing holds the lexical lanes answer nothing, so the order is the
  // vector lane's, and it is the claim: each file's own words put that file
  // first. The wave waits for typing to pause, so each query is waited out.
  await simPage.keyboard.press('ControlOrMeta+k')
  const palette = simPage.getByRole('dialog')
  const passages = palette.locator('[data-group="passages"]')
  const firstPassage = passages.locator('[cmdk-item]').first()
  for (const [words, file, other] of [
    [DECK_WORDS, DECK, TEAM],
    [TEAM_WORDS, TEAM, DECK],
  ] as const) {
    await palette.getByRole('combobox').fill(`${words} ${NOWHERE}`)
    await expect(passages.locator('[data-running]')).toHaveCount(0)
    await expect(firstPassage).toContainText(words)
    await expect(firstPassage).toContainText(file)
    await expect(firstPassage).not.toContainText(other)
  }
  // The email is found by its own words, which no file holds.
  await palette.getByRole('combobox').fill(`${BODY_WORDS} ${NOWHERE}`)
  await expect(passages.locator('[data-running]')).toHaveCount(0)
  await expect(firstPassage).toContainText(BODY_WORDS)
  await expect(firstPassage).toContainText(SUBJECT)
  await simPage.keyboard.press('Escape')

  // (d) Ask: the stand-in calls search_records, reads its answer, and says
  // the rule's sentence.
  await simPage.goto(`${sim.url}/ask`)
  await simPage.getByRole('textbox', { name: 'Ask' }).fill(QUESTION)
  await simPage.keyboard.press('ControlOrMeta+Enter')
  await expect(
    simPage.locator('[data-turn="assistant"]', { hasText: ANSWER }),
  ).toBeVisible({ timeout: 30_000 })

  // (e) What the app sent: the email and the deck to a chat model, the
  // deck's words to the embedding model, the palette's queries to it too,
  // and the deck's words back to Ask's model inside the tool's answer.
  const requests = await model.requests()
  const chat = requests.filter((r) => r.path === '/v1/messages')
  const embeds = requests.filter((r) => r.path === '/api/embed')
  expect(
    chat.some(
      (r) =>
        bodyText(r).includes(SUBJECT) && bodyText(r).includes('first call'),
    ),
    'a chat request carried the email',
  ).toBe(true)
  const asks = chat.filter((r) =>
    bodyText(r).includes('You answer questions about the reader'),
  )
  expect(
    chat.some((r) => !asks.includes(r) && bodyText(r).includes(DECK_WORDS)),
    'a chat request outside Ask carried the deck text',
  ).toBe(true)
  expect(
    embeds.some(
      (r) =>
        bodyText(r).includes(DECK_WORDS) && bodyText(r).includes('North Sea'),
    ),
    'an embedding request carried the deck text',
  ).toBe(true)
  expect(
    embeds.some((r) => bodyText(r).includes(BODY_WORDS)),
    'an embedding request carried the email body',
  ).toBe(true)
  for (const words of [DECK_WORDS, TEAM_WORDS])
    expect(
      embeds.some((r) => bodyText(r).includes(`${words} ${NOWHERE}`)),
      `the palette embedded "${words} ${NOWHERE}"`,
    ).toBe(true)
  expect(
    asks.some(
      (r) =>
        bodyText(r).includes('tool_result') && bodyText(r).includes(DECK_WORDS),
    ),
    "Ask's model read the deck's words in the tool's answer",
  ).toBe(true)

  // (f) Nothing failed along the way.
  expect(await sim.failedRuns()).toEqual([])
})
