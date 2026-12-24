import { expect, test } from '../harness/fixtures.ts'

/**
 * A feed, start to finish, on the simulated web: the admin pastes a site's
 * address, the app finds the feed behind it, its headlines arrive, and a
 * headline published later arrives at the next poll. Nothing here reaches
 * the real internet: the site and its feed are lines in the world file.
 */

const SITE = 'https://deeptechwire.example'

const item = (slug: string, title: string, minutesAgo: number) => `
    <item>
      <title>${title}</title>
      <link>${SITE}/${slug}</link>
      <guid>${SITE}/${slug}</guid>
      <pubDate>${new Date(Date.now() - minutesAgo * 60_000).toUTCString()}</pubDate>
      <description>${title}, in two sentences. A second sentence.</description>
    </item>`

const feed = (
  items: ReadonlyArray<string>,
) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Deep Tech Wire</title>
    <link>${SITE}</link>
    <description>Funding and science news for deep tech.</description>${items.join('')}
  </channel>
</rss>`

test('a site address becomes a feed, and a later headline arrives at the next poll', async ({
  sim,
  simPage: page,
}) => {
  const first = [
    item('sodium-ion-line', 'Sodium-ion maker opens a pilot line', 90),
    item('photonic-tapeout', 'Photonic interconnect startup tapes out', 60),
    item('orbital-refuel', 'Orbital refuelling demo slips a quarter', 30),
  ]
  sim.world([
    {
      provider: 'web',
      op: 'page',
      url: `${SITE}/`,
      body: `<!doctype html><html><head><title>Deep Tech Wire</title>
        <link rel="alternate" type="application/rss+xml" title="Deep Tech Wire" href="${SITE}/feed.xml">
        </head><body><h1>Deep Tech Wire</h1></body></html>`,
    },
    {
      provider: 'web',
      op: 'page',
      url: `${SITE}/feed.xml`,
      contentType: 'application/rss+xml; charset=utf-8',
      body: feed(first),
    },
  ])

  // A headline in the list; the one being read shows its title a second time.
  const headline = (title: string) => page.getByRole('link', { name: title })

  // The admin knows the site, not where its feed lives.
  await page.goto(`${sim.url}/feeds`)
  await page.getByRole('button', { name: 'Add feed', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add feed' })
  await dialog.getByLabel('Feed or site URL').fill(`${SITE}/`)
  await expect(dialog.getByText('Deep Tech Wire')).toBeVisible()
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()

  await sim.run('feed.poll')
  await page.goto(`${sim.url}/feeds`)
  await expect(headline('Sodium-ion maker opens a pilot line')).toBeVisible()
  await expect(
    headline('Orbital refuelling demo slips a quarter'),
  ).toBeVisible()

  // The site publishes; the next poll brings the headline and only it.
  sim.world([
    {
      provider: 'web',
      op: 'page',
      url: `${SITE}/feed.xml`,
      contentType: 'application/rss+xml; charset=utf-8',
      body: feed([
        item('fusion-magnet', 'Fusion magnet hits field record', 1),
        ...first,
      ]),
    },
  ])
  await sim.run('feed.poll')
  await page.goto(`${sim.url}/feeds`)
  await expect(headline('Fusion magnet hits field record')).toBeVisible()
  await expect(headline('Sodium-ion maker opens a pilot line')).toHaveCount(1)

  expect(await sim.failedRuns()).toEqual([])
})
