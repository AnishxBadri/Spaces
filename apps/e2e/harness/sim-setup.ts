import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdmin } from './admin.ts'
import { assertUntouched, countOutsideRows, startInstance } from './instance.ts'
import { ENV } from './shared.ts'
import { SIM_OWNER, installPlugins } from './sim.ts'
import { startSimModel } from './sim-model.ts'

/**
 * Global setup for `pnpm sim`: one instance with its worker and the provider
 * fakes, filled from a world file the specs append to.
 *
 * - The owner is made through the real first-run flow, as everywhere here.
 * - The plugins and their connections are placed before the worker starts,
 *   because the worker reads both at boot.
 * - The connections are two years old: sync writes nothing older than its
 *   connection, so that is how far back a world may reach.
 * - The world file names the owner first, so each member's mailbox and
 *   calendar is their own and a line naming no account is the owner's.
 * - The stand-in model server starts first and answers on loopback. Nothing
 *   points the app at it until a spec saves a credential with its address
 *   in Settings, so a workspace without AI stays one until then.
 *
 * The teardown makes the harness's usual promise: the instance stops, its
 * database and DATA_DIR go, and the dev and unit-suite databases hold the
 * rows they held before.
 */

const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000

export default async function simSetup() {
  const before = await countOutsideRows()

  const worldDir = mkdtempSync(join(tmpdir(), 'spaces-sim-world-'))
  const world = join(worldDir, 'world.jsonl')
  // A mailbox or calendar line naming no account is the owner's; a line
  // naming a member's address is in that member's mailbox alone.
  writeFileSync(
    world,
    `${JSON.stringify({ provider: 'world', op: 'owner', account: SIM_OWNER.email })}\n`,
  )
  // The owner's saved session, read by every spec. It lives with the run's
  // world, not at a fixed path: a session cookie is scoped to `localhost`
  // whatever the port, so a second run writing the same file would hand
  // this run's pages a session this instance never issued.
  const storage = join(worldDir, 'owner.storage.json')

  const modelLog = join(worldDir, 'model.log')
  const model = await startSimModel(modelLog)
  const sim = await startInstance('sim', {
    SPACES_FAKE_PROVIDERS: '1',
    SPACES_FAKE_WORLD: world,
  }).catch(async (err: unknown) => {
    await model.stop()
    rmSync(worldDir, { recursive: true, force: true })
    throw err
  })
  const stop = async () => {
    await sim.stop()
    await model.stop()
    rmSync(worldDir, { recursive: true, force: true })
  }
  try {
    await createAdmin(
      sim.url,
      () => readFile(sim.logFile, 'utf8'),
      storage,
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
    process.env[ENV.simStorage] = storage
    process.env[ENV.simModelUrl] = model.url
    process.env[ENV.simDay] = new Date().toISOString().slice(0, 10)
  } catch (err) {
    // stop() removes the log with the database; print the end of it first,
    // since that is where a worker that would not boot says why.
    const log = await readFile(sim.logFile, 'utf8').catch(() => '')
    console.error(`[sim] instance log (tail):\n${log.slice(-6000)}`)
    const modelOut = await readFile(modelLog, 'utf8').catch(() => '')
    if (modelOut !== '')
      console.error(
        `[sim] stand-in model log (tail):\n${modelOut.slice(-2000)}`,
      )
    await stop()
    throw err
  }

  return async () => {
    await stop()
    await assertUntouched(before)
  }
}
