import { defineConfig, devices } from '@playwright/test'
import { launchOptions } from './harness/shared.ts'

/**
 * `pnpm sim` — the simulation: the built app with its worker, every outside
 * service answered by the provider fakes, driven by a world file. A config of
 * its own, not a project of playwright.config.ts, so `pnpm e2e` never boots
 * the worker and never picks up sim/: that config's testDir is specs/, this
 * one's is sim/.
 *
 * One worker, no retries, as the browser suite: the specs share one
 * workspace, and a retry would hide the flake a simulation exists to find.
 * A spec waits on real jobs, so its timeout is longer.
 */
export default defineConfig({
  testDir: './sim',
  globalSetup: './harness/sim-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: process.env.CI !== undefined,
  timeout: 120_000,
  outputDir: 'test-results/sim',
  reporter: process.env.CI !== undefined ? [['list'], ['github']] : 'list',
  use: {
    trace: 'retain-on-failure',
    launchOptions: launchOptions(),
  },
  projects: [
    {
      name: 'sim',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
})
