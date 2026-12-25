import type { LaunchOptions } from '@playwright/test'

/**
 * What global setup hands the specs. Playwright forks its workers after
 * global setup returns, so `process.env` is the channel — these are the
 * names, in one place.
 */
export const ENV = {
  firstrunUrl: 'E2E_FIRSTRUN_URL',
  firstrunLog: 'E2E_FIRSTRUN_LOG',
  firstrunDb: 'E2E_FIRSTRUN_DATABASE_URL',
  mainUrl: 'E2E_MAIN_URL',
  mainLog: 'E2E_MAIN_LOG',
  mainDb: 'E2E_MAIN_DATABASE_URL',
  adminStorage: 'E2E_ADMIN_STORAGE',
  /**
   * Set by the caller, not by a setup: the composed image to smoke. When
   * present the suite runs the image project instead of booting its own
   * instances.
   */
  imageUrl: 'E2E_IMAGE_URL',
  /** The screenshot pipeline's one instance. */
  shotsUrl: 'E2E_SHOTS_URL',
  shotsDb: 'E2E_SHOTS_DATABASE_URL',
  /** The simulation's instance: the app, its worker and the provider fakes. */
  simUrl: 'E2E_SIM_URL',
  simDb: 'E2E_SIM_DATABASE_URL',
  simLog: 'E2E_SIM_LOG',
  simWorld: 'E2E_SIM_WORLD',
  simStorage: 'E2E_SIM_STORAGE',
  /** The stand-in model server's address, for a credential's base URL and its control routes. */
  simModelUrl: 'E2E_SIM_MODEL_URL',
  /** The day the run started, `YYYY-MM-DD`: the day the invented fund moves in. */
  simDay: 'E2E_SIM_DAY',
} as const

export type EnvName = (typeof ENV)[keyof typeof ENV]

export function fromEnv(name: EnvName): string {
  const value = process.env[name]
  if (value === undefined || value === '')
    throw new Error(`[e2e] ${name} is unset — global setup did not run`)
  return value
}

/** The admin global setup creates on `main` through the first-run flow. */
export const ADMIN = {
  name: 'E2E Admin',
  email: 'admin@e2e.spaces.test',
  password: 'correct horse battery staple',
} as const

/**
 * Chromium from Playwright's own download (`playwright install chromium`,
 * which CI runs), unless PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH names another —
 * for a machine that ships a browser of its own and cannot download one.
 */
export function launchOptions(): LaunchOptions {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  return executablePath === undefined || executablePath === ''
    ? {}
    : { executablePath }
}
