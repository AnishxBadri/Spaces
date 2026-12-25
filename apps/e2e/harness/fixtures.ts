import { readFile } from 'node:fs/promises'
import { test as base } from '@playwright/test'
import type { Page } from '@playwright/test'
import { Client } from 'pg'
import { ENV, fromEnv } from './shared.ts'
import type { EnvName } from './shared.ts'
import { appendWorld, failedRuns, runJob, settle, withDb } from './sim.ts'
import type { FailedRun, WorldLine } from './sim.ts'
import { modelRequests, resetModel, setModelRules } from './sim-model.ts'
import type { ModelRequest, ModelRule } from './sim-model.ts'

type Target = {
  /** Where the instance answers, `http://localhost:<port>`. */
  readonly url: string
  /** `select count(*) from "user"` on the instance's own database. */
  readonly userCount: () => Promise<number>
  /**
   * Marks the server log where it ends now; the returned function reads
   * what the server has written since. Better Auth answers every hook
   * refusal with one generic `FAILED_TO_CREATE_USER` and logs the hook's own
   * error beside it, so the log is where a spec tells *which* check refused
   * — the setup-token hook, the closed-signup hook, or something else
   * entirely (the CSRF origin check, the rate limiter) that would make a
   * refusal pass for the wrong reason.
   */
  readonly logMark: () => Promise<() => Promise<string>>
}

function target(urlVar: EnvName, logVar: EnvName, dbVar: EnvName): Target {
  const url = fromEnv(urlVar)
  const logFile = fromEnv(logVar)
  const connectionString = fromEnv(dbVar)
  return {
    url,
    logMark: async () => {
      const at = (await readFile(logFile, 'utf8')).length
      return async () => (await readFile(logFile, 'utf8')).slice(at)
    },
    userCount: async () => {
      const client = new Client({ connectionString })
      await client.connect()
      try {
        const res = await client.query<{ n: string }>(
          'select count(*)::text as n from "user"',
        )
        return Number(res.rows.at(0)?.n ?? 0)
      } finally {
        await client.end()
      }
    },
  }
}

/** The simulation's instance (`pnpm sim` only): the app, its worker and the fakes. */
type Sim = {
  readonly url: string
  /** A query session on the instance's own database. */
  readonly db: <T>(run: (client: Client) => Promise<T>) => Promise<T>
  /** What the outside does next: lines appended to the world file. */
  readonly world: (lines: ReadonlyArray<WorldLine>) => void
  /**
   * Send a job as its schedule would, and wait for every queue to empty: a
   * minute unless `timeoutMs` says a journey's volume needs longer.
   */
  readonly run: (
    queue: string,
    data?: object,
    timeoutMs?: number,
  ) => Promise<void>
  readonly settle: (timeoutMs?: number) => Promise<void>
  /** Every job run so far that failed. */
  readonly failedRuns: () => Promise<Array<FailedRun>>
  /** As `Target.logMark`: what the server and worker wrote since the mark. */
  readonly logMark: () => Promise<() => Promise<string>>
  /** The stand-in model server, reached once a Settings credential points at `url`. */
  readonly model: {
    readonly url: string
    readonly setRules: (rules: ReadonlyArray<ModelRule>) => Promise<void>
    readonly requests: () => Promise<Array<ModelRequest>>
    readonly reset: () => Promise<void>
  }
}

/**
 * The two instances global setup booted: `main` has an admin, `firstRun`
 * has nobody. A spec names the one it needs; nothing is shared implicitly
 * through `baseURL`, because the two answer on different ports.
 */
// The fixture callback is named `provide`, not Playwright's usual `use`: the
// react-hooks lint rule reads any call to `use()` as React's hook.
export const test = base.extend<{
  main: Target
  firstRun: Target
  /** The composed image's address (the image project only). */
  imageUrl: string
  /** A page signed in as the admin global setup created. */
  adminPage: Page
  sim: Sim
  /** A page signed in as the simulation's owner. */
  simPage: Page
}>({
  // eslint-disable-next-line no-empty-pattern -- Playwright's fixture signature
  main: async ({}, provide) => {
    await provide(target(ENV.mainUrl, ENV.mainLog, ENV.mainDb))
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright's fixture signature
  firstRun: async ({}, provide) => {
    await provide(target(ENV.firstrunUrl, ENV.firstrunLog, ENV.firstrunDb))
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright's fixture signature
  imageUrl: async ({}, provide) => {
    await provide(fromEnv(ENV.imageUrl))
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright's fixture signature
  sim: async ({}, provide) => {
    const databaseUrl = fromEnv(ENV.simDb)
    const logFile = fromEnv(ENV.simLog)
    const world = fromEnv(ENV.simWorld)
    const modelUrl = fromEnv(ENV.simModelUrl)
    await provide({
      url: fromEnv(ENV.simUrl),
      db: (run) => withDb(databaseUrl, run),
      world: (lines) => appendWorld(world, lines),
      run: (queue, data, timeoutMs) =>
        runJob(databaseUrl, queue, data, timeoutMs),
      settle: (timeoutMs) => settle(databaseUrl, timeoutMs),
      failedRuns: () => failedRuns(databaseUrl),
      logMark: async () => {
        const at = (await readFile(logFile, 'utf8')).length
        return async () => (await readFile(logFile, 'utf8')).slice(at)
      },
      model: {
        url: modelUrl,
        setRules: (rules) => setModelRules(modelUrl, rules),
        requests: () => modelRequests(modelUrl),
        reset: () => resetModel(modelUrl),
      },
    })
  },
  simPage: async ({ browser }, provide) => {
    const context = await browser.newContext({
      storageState: fromEnv(ENV.simStorage),
    })
    await provide(await context.newPage())
    await context.close()
  },
  adminPage: async ({ browser }, provide) => {
    const context = await browser.newContext({
      storageState: fromEnv(ENV.adminStorage),
    })
    await provide(await context.newPage())
    await context.close()
  },
})

export { expect } from '@playwright/test'
