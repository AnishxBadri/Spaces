import { assistant, mintToken } from '../harness/assistant.ts'
import { expect, test } from '../harness/fixtures.ts'
import { FUND_MEMBERS } from '../harness/fund.ts'
import { northlight } from '../harness/northlight.ts'
import type { DealStory } from '../harness/story.ts'

/**
 * The day the fund moves in, the owner has an assistant write up a deal in
 * diligence from the story. The owner types what its space asks of a company
 * into the space's Criteria. An assistant offers how the space wants its
 * memos worded, which the owner takes in Review, and writes the space's
 * memo, where the deal stands, its investment memo and the tasks the last
 * meetings raised.
 *
 * Then the app is read as a person and as an assistant would read it. The
 * deal's record shows the notes and the tasks, the Tasks page lists what is
 * due, and one request for the deal's context answers with the space's
 * criteria and the write-up together, which is what the story being one
 * story buys.
 */

const story = northlight()
const owner = FUND_MEMBERS[0]

const written = (d: DealStory) =>
  d.champion.email === owner.email &&
  d.folder !== null &&
  d.brief !== null &&
  d.note !== null &&
  d.memo !== null &&
  !d.beats.some((b) => b.kind === 'decision')

const deal = story.deals.find(written)

test('a deal in diligence is written up from the story, and reads back whole', async ({
  sim,
  simPage: page,
}) => {
  test.skip(deal === undefined, 'no deal of the owner’s is in diligence')
  if (
    deal === undefined ||
    deal.brief === null ||
    deal.note === null ||
    deal.memo === null
  )
    return
  const { brief, note, memo } = deal
  const spaceMemo = story.memos.find((m) => m.space === brief.space)
  expect(spaceMemo, 'the space has a memo').toBeDefined()

  const ids = await sim.db(async (client) => ({
    deal: (
      await client.query<{ id: string }>(
        `select id from entity where kind = 'deal' and merged_into_id is null
            and canonical_name = $1`,
        [deal.deal.company],
      )
    ).rows.at(0)?.id,
    space: (
      await client.query<{ id: string }>(
        `select s.entity_id as id from space s
           join entity e on e.id = s.entity_id
          where e.canonical_name = $1 and e.archived_at is null`,
        [brief.space],
      )
    ).rows.at(0)?.id,
    members: (
      await client.query<{ email: string }>(`select email from "user"`)
    ).rows.map((r) => r.email),
  }))
  test.skip(
    ids.deal === undefined || ids.space === undefined,
    'the fund has not been imported in this run',
  )
  if (ids.deal === undefined || ids.space === undefined) return

  const mcp = assistant(
    sim.url,
    await mintToken(page, sim.url, 'Move-in assistant', false),
  )
  expect(await mcp.hello('northlight-move-in')).toBe(200)

  // What the space asks of a company goes in its Criteria, typed by its owner.
  await page.goto(`${sim.url}/spaces/${ids.space}`)
  const criteria = page.getByRole('region', { name: 'Criteria' })
  await criteria.getByRole('button', { name: /What belongs here/ }).click()
  await criteria
    .getByRole('textbox', { name: 'Criteria' })
    .fill(brief.criteriaText)
  await criteria.getByRole('textbox', { name: 'Criteria' }).press('Enter')
  await expect(criteria).toContainText(brief.criteria.at(-1)?.wants ?? '')
  await sim.settle()

  // How the space wants its memos worded is offered, and waits for the owner.
  await mcp.say('propose_memory', {
    text: brief.habit,
    for: ids.space,
    because: `${brief.lead.name} asked for every ${brief.space} memo to be written this way.`,
  })
  expect(await mcp.say('list_proposals', { status: 'open' })).toContain(
    brief.habit,
  )
  await page.goto(`${sim.url}/review`)
  await expect(page.getByText(brief.habit).first()).toBeVisible()
  await page.getByRole('button', { name: 'Remember', exact: true }).click()
  // An accept is written when its undo window closes.
  await expect
    .poll(() => mcp.say('list_proposals', { status: 'accepted' }), {
      timeout: 60_000,
    })
    .toContain(brief.habit)

  // The memos and the note are written at once, each filed where it belongs.
  if (spaceMemo !== undefined)
    expect(
      await mcp.say('write_note', {
        title: spaceMemo.title,
        body: spaceMemo.body,
        about: ids.space,
      }),
    ).toContain('Written')
  for (const text of [note, memo])
    expect(
      await mcp.say('write_note', {
        title: text.title,
        body: text.body,
        about: ids.deal,
      }),
    ).toContain('Written')

  // The tasks the last meetings raised, each to its member and its day.
  const tasks = deal.tasks.filter((t) => ids.members.includes(t.assignee.email))
  expect(tasks.length).toBeGreaterThan(0)
  for (const task of tasks)
    expect(
      await mcp.say('create_task', {
        text: task.title,
        due: task.due,
        about: [ids.deal],
        assignee: task.assignee.email,
      }),
      task.title,
    ).toContain('Written')
  await sim.settle()

  // As a person reads it: the deal's record holds the notes and the tasks.
  await page.goto(`${sim.url}/deals/${ids.deal}?tab=notes`)
  for (const text of [note, memo])
    await expect(page.getByText(text.title).first()).toBeVisible()
  await page.goto(`${sim.url}/deals/${ids.deal}`)
  const mine = tasks.filter((t) => t.assignee.email === owner.email)
  for (const task of mine)
    await expect(page.getByText(task.title).first()).toBeVisible()
  await page.goto(`${sim.url}/tasks`)
  for (const task of mine)
    await expect(page.getByText(task.title).first()).toBeVisible()
  await page.goto(`${sim.url}/spaces/${ids.space}?tab=notes`)
  if (spaceMemo !== undefined)
    await expect(page.getByText(spaceMemo.title).first()).toBeVisible()

  // As an assistant reads it: one request for the deal answers with what
  // its space asks and where the deal stands.
  const context = await mcp.say('get_context', {
    entity: ids.deal,
    task: `Is ${deal.deal.company} ready for the investment committee?`,
  })
  console.log(
    `[writeup] context for ${deal.deal.company}: ${String(context.length)} characters`,
  )
  // What its space asks and how it wants a memo worded reach the deal
  // through its company, which is what is filed there.
  expect(context).toContain(`Criteria · ${brief.space}: ${brief.criteriaText}`)
  expect(context).toContain(brief.habit)
  // So do the conversations, which stand on the company and its people, or
  // on the company their title names: the committee among them.
  const lastHeld = deal.beats
    .filter((b) => b.kind === 'meeting' && !b.upcoming)
    .at(-1)
  expect(lastHeld?.kind).toBe('meeting')
  if (lastHeld?.kind === 'meeting') expect(context).toContain(lastHeld.title)
  expect(context).toContain(note.title)
  expect(context).toContain(deal.profile.edgeLine)
  for (const task of tasks) expect(context).toContain(task.title)
  const listed = await mcp.say('list_tasks', {})
  for (const task of mine) expect(listed).toContain(task.title)
  expect(await sim.failedRuns()).toEqual([])
})
