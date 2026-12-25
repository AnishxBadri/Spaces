import { expect, test } from '../harness/fixtures.ts'
import { northlight } from '../harness/northlight.ts'
import { feedWorld } from '../harness/story.ts'
import type { SpaceFeed } from '../harness/story.ts'

/**
 * A space's trade publication. Every space in the story has one, and what
 * it prints is about the companies that space holds: a customer signed, a
 * round closed. The owner adds it as a feed filed under its space, and the
 * headlines that arrive are the story's.
 */

const story = northlight()
/** A headline older than this is never stored: the app keeps ninety days. */
const KEPT = story.now - 85 * 24 * 60 * 60 * 1000
const kept = (feed: SpaceFeed) => feed.items.filter((item) => item.at > KEPT)
/** The space whose publication has had the most to say lately. */
const feed = [...story.feeds].sort((a, b) => kept(b).length - kept(a).length)[0]
const recent = kept(feed)

test('a space’s trade publication is added under the space, and its headlines are the story’s', async ({
  sim,
  simPage: page,
}) => {
  test.skip(recent.length === 0, 'no space has recent news at this fund size')
  const spaceId = await sim.db(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `select s.entity_id as id from space s
           join entity e on e.id = s.entity_id
          where e.canonical_name = $1 and e.archived_at is null`,
          [feed.space],
        )
      ).rows.at(0)?.id,
  )
  test.skip(spaceId === undefined, 'the fund’s spaces are not made in this run')

  sim.world(feedWorld(feed))
  await page.goto(`${sim.url}/feeds`)
  await page.getByRole('button', { name: 'Add feed', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add feed' })
  await dialog.getByLabel('Feed or site URL').fill(`${feed.site}/`)
  await expect(dialog.getByText(feed.name, { exact: true })).toBeVisible()
  await dialog.getByLabel('Spaces').click()
  await page.getByRole('combobox', { name: 'Spaces' }).fill(feed.space)
  await page.getByRole('option', { name: feed.space, exact: true }).click()
  await page.keyboard.press('Escape')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()

  await sim.run('feed.poll')
  await page.goto(`${sim.url}/feeds`)
  for (const item of recent)
    await expect(
      page.getByRole('link', { name: item.title }).first(),
    ).toBeVisible()
  // What the publication printed more than ninety days ago is not kept.
  for (const item of feed.items.filter((i) => !recent.includes(i)).slice(0, 3))
    await expect(page.getByRole('link', { name: item.title })).toHaveCount(0)

  // The feed is the space's, and every headline names a company filed there.
  const held = await sim.db(async (client) => ({
    filed: (
      await client.query<{ name: string }>(
        `select e.canonical_name as name from feed f
           join feed_space fs on fs.feed_id = f.id
           join entity e on e.id = fs.space_id
          where f.url like $1`,
        [`${feed.site}%`],
      )
    ).rows.map((r) => r.name),
    companies: (
      await client.query<{ name: string }>(
        `select e.canonical_name as name from entity e
           join entity_space es on es.entity_id = e.id
          where es.space_id = $1 and e.kind = 'company'
            and e.merged_into_id is null`,
        [spaceId],
      )
    ).rows.map((r) => r.name),
  }))
  expect(held.filed).toEqual([feed.space])
  for (const item of feed.items)
    expect(held.companies, item.title).toContain(item.company)
  expect(await sim.failedRuns()).toEqual([])
})
