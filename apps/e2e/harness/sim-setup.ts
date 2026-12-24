import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdmin } from './admin.ts'
import { assertUntouched, countOutsideRows, startInstance } from './instance.ts'
import { ENV } from './shared.ts'
import { SIM_OWNER, installPlugins } from './sim.ts'

/**
 * Global setup for `pnpm sim`: one instance with its worker and the provider
 * fakes, filled from a world file the specs append to.
 *
 * - The owner is made through the real first-run flow, as everywhere here.
 * - The plugins and their connections are placed before the worker starts,
 *   because the worker reads both at boot.
 * - The connections are two years old: sync writes nothing older than its
 *   connection, so that is how far back a world may reach.
 *
 * The teardown makes the harness's usual promise: the instance stops, its
 * database and DATA_DIR go, and the dev and unit-suite databases hold the
 * rows they held before.
 */

/** The owner's saved session, read by every spec. */
export const SIM_STORAGE = fileURLToPath(
  new URL('../test-results/sim-auth/owner.storage.json', import.meta.url),
)

const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000

export default async function simSetup() {
  const before = await countOutsideRows()

  const worldDir = mkdtempSync(join(tmpdir(), 'spaces-sim-world-'))
  const world = join(worldDir, 'world.jsonl')
  writeFileSync(world, '')

  const sim = await startInstance('sim', {
    SPACES_FAKE_PROVIDERS: '1',
    SPACES_FAKE_WORLD: world,
  })
  const stop = async () => {
    await sim.stop()
    rmSync(worldDir, { recursive: true, force: true })
  }
  try {
    await createAdmin(
      sim.url,
      () => readFile(sim.logFile, 'utf8'),
      SIM_STORAGE,
      SIM_OWNER,
    )
    await installPlugins({
      dataDir: sim.dataDir,
      databaseUrl: sim.databaseUrl,
      ownerEmail: SIM_OWNER.email,
      connectedAt: new Date(Date.now() - TWO_YEARS_MS),
    })
    await sim.startWorker()

    process.env[ENV.simUrl] = sim.url
    process.env[ENV.simDb] = sim.databaseUrl
    process.env[ENV.simLog] = sim.logFile
    process.env[ENV.simWorld] = world
    process.env[ENV.simStorage] = SIM_STORAGE
  } catch (err) {
    // stop() removes the log with the database; print the end of it first,
    // since that is where a worker that would not boot says why.
    const log = await readFile(sim.logFile, 'utf8').catch(() => '')
    console.error(`[sim] instance log (tail):\n${log.slice(-6000)}`)
    await stop()
    throw err
  }

  return async () => {
    await stop()
    await assertUntouched(before)
  }
}
