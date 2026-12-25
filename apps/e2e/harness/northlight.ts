import { buildFund } from './fund.ts'
import { ENV, fromEnv } from './shared.ts'
import { buildStory } from './story.ts'
import type { Story } from './story.ts'

let held: Story | null = null

/**
 * Northlight Ventures as every journey of one run sees it: the fund at the
 * run's size and its story as of the day the run started. Journeys run in
 * separate processes, so each builds it, and the seed and the day make each
 * build the same one.
 */
export function northlight(): Story {
  if (held !== null) return held
  const now = Date.parse(`${fromEnv(ENV.simDay)}T00:00:00.000Z`)
  const fund = buildFund({
    deals: Number(process.env.SIM_FUND_DEALS ?? '2141'),
    now,
  })
  held = buildStory(fund, now)
  return held
}
