import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createHash, sign } from 'node:crypto'
import { Effect, Exit } from 'effect'
import { eq, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { db } from '@spaces/db'
import { credential, entity, integration } from '@spaces/db/schema'
import { readTar, writeTar } from '@spaces/sdk/pack'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { fixturePlugin, fixtureSigner } from '@spaces/core/plugins/fixtures'
import type { FixturePlugin } from '@spaces/core/plugins/fixtures'
import { CORE_VERSION } from '@spaces/core/plugins/core-version'
import { loadPluginTrust } from '@spaces/core/plugins/trust'
import type { EntryToVerify, PluginTrust } from '@spaces/core/plugins/verify'
import { resolveEntity } from '../entities/resolve'
import { storeCredential } from '../vault/index'
import {
  PLUGIN_CHANGED,
  installPlugin,
  uninstallPlugin,
  upgradePlugin,
} from './install'
import { pluginSchemaName } from './schema'

/**
 * One pause for an interleaving with no sleeps. Once armed, the next
 * `db.transaction` or `readdir` (only a prune lists a directory) waits there
 * until the test opens it; the test runs another installer in full meanwhile.
 */
const interleave = vi.hoisted(() => {
  const state = {
    armed: false,
    reached: () => {},
    release: Promise.resolve(),
  }
  return {
    prepare: () => {
      let open: () => void = () => {}
      state.release = new Promise<void>((resolve) => {
        open = resolve
      })
      const reached = new Promise<void>((resolve) => {
        state.reached = resolve
      })
      return { reached, open: () => open() }
    },
    arm: () => {
      state.armed = true
    },
    disarm: () => {
      state.armed = false
    },
    pause: async () => {
      if (!state.armed) return
      state.armed = false
      state.reached()
      await state.release
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>()
  return {
    ...real,
    readdir: async (dir: string) => {
      await interleave.pause()
      return real.readdir(dir)
    },
  }
})

/**
 * The installer against a real database and a scratch data directory:
 * install, the eight refusals writing nothing, upgrade keeping one version
 * back, and uninstall keeping the row for provenance.
 */

const signer = fixtureSigner()
let trust: PluginTrust
let notified: Array<string>
let listener: PoolClient

beforeAll(async () => {
  const keysDir = mkdtempSync(path.join(tmpdir(), 'spaces-install-keys-'))
  signer.trustIn(keysDir)
  trust = await Effect.runPromise(
    loadPluginTrust({
      keysDir,
      dataDir: mkdtempSync(path.join(tmpdir(), 'spaces-install-trust-')),
    }),
  )
  // A pooled connection held for the file: what the worker's LISTEN hears.
  listener = await db.$client.connect()
  await listener.query(`listen ${PLUGIN_CHANGED}`)
  listener.on('notification', (n) => notified.push(n.payload ?? ''))
})

afterAll(async () => {
  listener.release()
})

let data: string
const plugins = () => path.join(data, 'plugins')

// Isolation is per file; each test here starts with no integration rows.
beforeEach(async () => {
  await db.execute(sql`truncate integration cascade`)
  data = mkdtempSync(path.join(tmpdir(), 'spaces-install-'))
  notified = []
})

const echo = (
  version: string,
  extra: Partial<Parameters<typeof fixturePlugin>[0]> = {},
) => fixturePlugin({ id: 'echo', version, signer, ...extra })

const install = (p: { tarball: Uint8Array; entry: EntryToVerify }) =>
  Effect.runPromise(
    installPlugin(
      { tarball: p.tarball, entry: p.entry, trust, actorId: FIXTURE_ACTOR.id },
      { dataDir: data },
    ),
  )

const upgrade = (p: FixturePlugin) =>
  Effect.runPromise(
    upgradePlugin(
      { tarball: p.tarball, entry: p.entry, trust },
      { dataDir: data },
    ),
  )

const uninstall = (pluginId: string, dropData = false) =>
  Effect.runPromise(uninstallPlugin({ pluginId, dropData }, { dataDir: data }))

const lockJson = (): unknown =>
  JSON.parse(readFileSync(path.join(plugins(), 'lock.json'), 'utf8'))

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

const bundleOf = (p: FixturePlugin) =>
  readTar(gunzipSync(p.tarball)).find((e) => e.path === 'bundle.mjs')?.data ??
  new Uint8Array()

/** Until the NOTIFY sent after commit reaches the listener. */
const heard = async (pluginId: string) => {
  for (let i = 0; i < 50 && !notified.includes(pluginId); i++)
    await new Promise((r) => setTimeout(r, 20))
  return notified.includes(pluginId)
}

const failureOf = <TValue, TError>(exit: Exit.Exit<TValue, TError>): TError => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const reason = exit.cause.reasons.find((r) => r._tag === 'Fail')
  if (reason?._tag !== 'Fail') throw new Error('expected a typed failure')
  return reason.error
}

const rowsOf = (pluginId: string) =>
  db.select().from(integration).where(eq(integration.capabilityId, pluginId))

describe('install', () => {
  it('lands the files, pins lock.json, writes the row and notifies', async () => {
    const v1 = echo('1.0.0', {
      files: { 'migrations/0001_init.sql': 'select 1;' },
    })
    const result = await install(v1)

    const dir = path.join(plugins(), 'echo')
    expect(readdirSync(path.join(dir, '1.0.0')).sort()).toEqual([
      'bundle.mjs',
      'manifest.json',
      'migrations',
    ])
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.0.0')
    expect(lockJson()).toEqual({
      core: CORE_VERSION,
      plugins: { echo: { version: '1.0.0', sha256: sha(bundleOf(v1)) } },
    })
    const [row] = await rowsOf('echo')
    expect(row).toMatchObject({
      id: result.integrationId,
      version: '1.0.0',
      enabled: true,
      status: 'installing',
      removedAt: null,
      createdBy: FIXTURE_ACTOR.id,
    })
    expect(row.manifest).toMatchObject({ id: 'echo', name: 'Echo' })
    expect(await heard('echo')).toBe(true)
  })

  it('refuses a second install of an installed plugin', async () => {
    await install(echo('1.0.0'))
    const exit = await Effect.runPromiseExit(
      installPlugin(
        { ...echo('1.0.0'), trust, actorId: null },
        { dataDir: data },
      ),
    )
    expect(failureOf(exit)).toMatchObject({
      _tag: 'InstallRefused',
      message: expect.stringContaining('already installed'),
    })
    expect(await rowsOf('echo')).toHaveLength(1)
  })
})

describe('a refused tarball writes nothing', () => {
  const good = () => echo('1.0.0')
  const signed = (bytes: Uint8Array, base: FixturePlugin) => ({
    tarball: bytes,
    entry: {
      ...base.entry,
      sha256: sha(bytes),
      sig: sign(null, bytes, signer.privateKey).toString('base64'),
    },
  })
  const tgz = (files: Array<{ path: string; body: string }>) =>
    gzipSync(
      writeTar(
        files.map((f) => ({
          path: f.path,
          data: new TextEncoder().encode(f.body),
        })),
      ),
    )

  const cases: Array<
    [string, () => { tarball: Uint8Array; entry: EntryToVerify }]
  > = [
    [
      'sha-mismatch',
      () => ({ ...good(), entry: { ...good().entry, sha256: '0'.repeat(64) } }),
    ],
    [
      'unknown-key',
      () => ({
        ...good(),
        entry: { ...good().entry, keyId: 'ed25519-0000000000000000' },
      }),
    ],
    [
      'bad-signature',
      () => {
        const g = good()
        return {
          ...g,
          entry: {
            ...g.entry,
            sig: sign(null, new Uint8Array([1]), signer.privateKey).toString(
              'base64',
            ),
          },
        }
      },
    ],
    [
      'unsigned',
      () => ({ ...good(), entry: { ...good().entry, sig: null, keyId: null } }),
    ],
    [
      'unreadable',
      () => signed(new TextEncoder().encode('not a tarball'), good()),
    ],
    [
      'unsafe-entry',
      () =>
        signed(
          tgz([
            { path: 'manifest.json', body: '{}' },
            { path: '../evil.mjs', body: 'x' },
          ]),
          good(),
        ),
    ],
    [
      'manifest-missing',
      () => signed(tgz([{ path: 'bundle.mjs', body: 'x' }]), good()),
    ],
    [
      'manifest-mismatch',
      () => {
        const other = fixturePlugin({ id: 'echo', version: '9.9.9', signer })
        return signed(other.tarball, good())
      },
    ],
  ]

  it.each(cases)(
    '%s: no directory, no lock.json edit, no row',
    async (code, make) => {
      // An existing lock.json must come through byte for byte.
      mkdirSync(plugins(), { recursive: true })
      const lock = `${JSON.stringify({ plugins: {} })}\n`
      writeFileSync(path.join(plugins(), 'lock.json'), lock)

      const exit = await Effect.runPromiseExit(
        installPlugin({ ...make(), trust, actorId: null }, { dataDir: data }),
      )
      expect(failureOf(exit)).toMatchObject({ _tag: 'PluginRefused', code })
      expect(readdirSync(plugins())).toEqual(['lock.json'])
      expect(readFileSync(path.join(plugins(), 'lock.json'), 'utf8')).toBe(lock)
      expect(await rowsOf('echo')).toEqual([])
      expect(notified).toEqual([])
    },
  )
})

/**
 * A deferred constraint trigger that fails the commit of any `integration`
 * update to a refused version: a commit failure after `land` ran, as real as
 * the database can make it.
 */
const commitGate = {
  create: () =>
    db.execute(
      sql.raw(`
        create table if not exists install_test_commit_gate (version text primary key);
        create or replace function install_test_refuse_commit() returns trigger
        language plpgsql as $$
        begin
          if exists (select 1 from install_test_commit_gate where version = new.version) then
            raise exception 'commit refused for %', new.version;
          end if;
          return null;
        end $$;
        drop trigger if exists install_test_refuse_commit on integration;
        create constraint trigger install_test_refuse_commit
          after update on integration deferrable initially deferred
          for each row execute function install_test_refuse_commit();
      `),
    ),
  refuse: (version: string) =>
    db.execute(
      sql`insert into install_test_commit_gate (version) values (${version})`,
    ),
  open: () => db.execute(sql`delete from install_test_commit_gate`),
  drop: () =>
    db.execute(
      sql.raw(`
        drop trigger if exists install_test_refuse_commit on integration;
        drop function if exists install_test_refuse_commit();
        drop table if exists install_test_commit_gate;
      `),
    ),
}

describe('upgrade', () => {
  beforeAll(async () => {
    await commitGate.create()
  })
  afterAll(async () => {
    await commitGate.drop()
  })
  beforeEach(async () => {
    await commitGate.open()
  })

  it('adds a version directory, swaps current, keeps one back and prunes the rest', async () => {
    const { integrationId } = await install(echo('1.0.0'))
    const v2 = echo('1.1.0', { bundle: 'export default { two: true }\n' })
    const second = await upgrade(v2)
    const dir = path.join(plugins(), 'echo')

    expect(second).toMatchObject({
      integrationId,
      version: '1.1.0',
      previous: '1.0.0',
    })
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')
    expect(existsSync(path.join(dir, '1.0.0', 'bundle.mjs'))).toBe(true)
    expect(lockJson()).toMatchObject({
      plugins: { echo: { version: '1.1.0', sha256: sha(bundleOf(v2)) } },
    })
    const [row] = await rowsOf('echo')
    expect(row).toMatchObject({
      id: integrationId,
      version: '1.1.0',
      status: 'installing',
      upgradedFrom: '1.0.0',
      upgradeMigrated: null,
    })
    expect(row.upgradedAt).toBeInstanceOf(Date)
    expect(await heard('echo')).toBe(true)

    const v3 = echo('2.0.0', { bundle: 'export default { three: true }\n' })
    await upgrade(v3)
    // Exactly one previous directory: the version before last is gone.
    expect(readdirSync(dir).sort()).toEqual(['1.1.0', '2.0.0', 'current'])
    expect(existsSync(path.join(dir, '1.0.0'))).toBe(false)
    expect(existsSync(path.join(dir, '1.1.0', 'bundle.mjs'))).toBe(true)
    expect(lstatSync(path.join(dir, 'current')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(path.join(dir, 'current'))).toBe('2.0.0')
    expect(lockJson()).toMatchObject({
      plugins: { echo: { version: '2.0.0', sha256: sha(bundleOf(v3)) } },
    })
    expect((await rowsOf('echo')).at(0)).toMatchObject({
      version: '2.0.0',
      upgradedFrom: '1.1.0',
      upgradeMigrated: null,
    })
  })

  it('a refused upgrade leaves current, lock.json, the row and its upgrade record as they were', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    await db
      .update(integration)
      .set({ upgradeMigrated: true })
      .where(eq(integration.capabilityId, 'echo'))
    const dir = path.join(plugins(), 'echo')
    const lockBefore = readFileSync(path.join(plugins(), 'lock.json'), 'utf8')
    const rowBefore = (await rowsOf('echo')).at(0)
    notified = []

    const v2 = echo('2.0.0')
    const exit = await Effect.runPromiseExit(
      upgradePlugin(
        {
          ...v2,
          entry: { ...v2.entry, sha256: '0'.repeat(64) },
          trust,
        },
        { dataDir: data },
      ),
    )
    expect(failureOf(exit)).toMatchObject({
      _tag: 'PluginRefused',
      code: 'sha-mismatch',
    })
    expect(readFileSync(path.join(plugins(), 'lock.json'), 'utf8')).toBe(
      lockBefore,
    )
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')
    expect(lockJson()).toMatchObject({
      plugins: { echo: { version: '1.1.0' } },
    })
    expect(readdirSync(dir).sort()).toEqual(['1.0.0', '1.1.0', 'current'])
    expect((await rowsOf('echo')).at(0)).toEqual(rowBefore)
    expect(notified).toEqual([])
  })

  it('a reinstall after uninstall starts with no upgrade record', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    await uninstall('echo')
    await install(echo('1.1.0'))
    expect((await rowsOf('echo')).at(0)).toMatchObject({
      upgradedFrom: null,
      upgradedAt: null,
      upgradeMigrated: null,
    })
  })

  it('a repeat of the version the row is at changes neither disk nor row and keeps the rollback directory', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    const dir = path.join(plugins(), 'echo')
    const rowBefore = (await rowsOf('echo')).at(0)
    const lockBefore = readFileSync(path.join(plugins(), 'lock.json'), 'utf8')

    // A double click, or boot autoupdate racing the button: both passed the
    // caller's check on a row read before the first landed.
    const again = await upgrade(echo('1.1.0'))

    expect(again).toMatchObject({ version: '1.1.0', previous: null })
    expect(existsSync(path.join(dir, '1.0.0', 'bundle.mjs'))).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['1.0.0', '1.1.0', 'current'])
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')
    expect(readFileSync(path.join(plugins(), 'lock.json'), 'utf8')).toBe(
      lockBefore,
    )
    expect((await rowsOf('echo')).at(0)).toEqual(rowBefore)
  })

  it('a retry after disk landed but the row did not records the upgrade from the row’s version, migrated', async () => {
    const { integrationId } = await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    // Disk at 1.1.0, the row back at 1.0.0 with no upgrade record: what an
    // upgrade whose transaction failed after `land` leaves behind.
    await db
      .update(integration)
      .set({
        version: '1.0.0',
        upgradedFrom: null,
        upgradedAt: null,
        upgradeMigrated: null,
      })
      .where(eq(integration.id, integrationId))
    const dir = path.join(plugins(), 'echo')
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')

    const retried = await upgrade(echo('1.1.0'))

    expect(retried).toMatchObject({ version: '1.1.0', previous: '1.0.0' })
    const row = (await rowsOf('echo')).at(0)
    // The worker may have loaded 1.1.0 and migrated with no record to mark:
    // the retry cannot claim a safe swap back.
    expect(row).toMatchObject({
      version: '1.1.0',
      upgradedFrom: '1.0.0',
      upgradeMigrated: true,
    })
    expect(row?.upgradedAt).toBeInstanceOf(Date)
    expect(existsSync(path.join(dir, '1.0.0', 'bundle.mjs'))).toBe(true)
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')
    expect(lockJson()).toMatchObject({
      plugins: { echo: { version: '1.1.0' } },
    })
  })

  it('a prune after the commit keeps what a later run landed in between', async () => {
    await install(echo('1.0.0'))
    const dir = path.join(plugins(), 'echo')
    const transaction = db.transaction.bind(db)
    let calls = 0
    // A's first transaction commits its move; only then is the pause armed,
    // so it catches what A does after the commit, never anything under it.
    const spy = vi
      .spyOn(db, 'transaction')
      .mockImplementation(async (run, config) => {
        const call = (calls += 1)
        await interleave.pause()
        const result = await transaction(run, config)
        if (call === 1) interleave.arm()
        return result
      })
    try {
      const gate = interleave.prepare()
      const first = upgrade(echo('1.1.0'))
      // A stops after its commit, or finishes if it does nothing after it.
      await Promise.race([gate.reached, first])
      interleave.disarm()
      // B, the worker's autoupdate against the Update button, takes 1.2.0.
      await upgrade(echo('1.2.0'))
      gate.open()
      await first
    } finally {
      interleave.disarm()
      spy.mockRestore()
    }

    expect((await rowsOf('echo')).at(0)).toMatchObject({
      version: '1.2.0',
      upgradedFrom: '1.1.0',
    })
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.2.0')
    expect(existsSync(path.join(dir, '1.2.0', 'bundle.mjs'))).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['1.1.0', '1.2.0', 'current'])
  })

  it('a commit that fails after the files landed keeps the directory the row’s upgrade record names', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    const dir = path.join(plugins(), 'echo')
    await commitGate.refuse('1.2.0')

    const exit = await Effect.runPromiseExit(
      upgradePlugin({ ...echo('1.2.0'), trust }, { dataDir: data }),
    )

    expect(failureOf(exit)).toMatchObject({ _tag: 'InstallFailed' })
    expect((await rowsOf('echo')).at(0)).toMatchObject({
      version: '1.1.0',
      upgradedFrom: '1.0.0',
    })
    expect(existsSync(path.join(dir, '1.0.0', 'bundle.mjs'))).toBe(true)
    expect(existsSync(path.join(dir, '1.1.0', 'bundle.mjs'))).toBe(true)

    // The retry, once commits go through, records the move from the row's
    // version and prunes only after it commits.
    await commitGate.open()
    await upgrade(echo('1.2.0'))
    expect((await rowsOf('echo')).at(0)).toMatchObject({
      version: '1.2.0',
      upgradedFrom: '1.1.0',
      upgradeMigrated: true,
    })
    expect(readdirSync(dir).sort()).toEqual(['1.1.0', '1.2.0', 'current'])
  })

  it('records no upgrade when the row’s version has no directory to go back to', async () => {
    await install(echo('1.0.0'))
    // A database restored without data/plugins.
    rmSync(path.join(plugins(), 'echo'), { recursive: true, force: true })

    const result = await upgrade(echo('1.1.0'))

    expect(result).toMatchObject({ version: '1.1.0', previous: null })
    expect((await rowsOf('echo')).at(0)).toMatchObject({
      version: '1.1.0',
      upgradedFrom: null,
      upgradedAt: null,
      upgradeMigrated: null,
    })
    const dir = path.join(plugins(), 'echo')
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.1.0')
    expect(existsSync(path.join(dir, '1.0.0'))).toBe(false)
  })

  it('refuses a version older than the row’s, touching neither disk nor row', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.2.0'))
    const dir = path.join(plugins(), 'echo')
    const rowBefore = (await rowsOf('echo')).at(0)
    const lockBefore = readFileSync(path.join(plugins(), 'lock.json'), 'utf8')
    notified = []

    // A caller that read the row at 1.0.0 and offered 1.1.0, landing after
    // another caller took 1.2.0.
    const exit = await Effect.runPromiseExit(
      upgradePlugin({ ...echo('1.1.0'), trust }, { dataDir: data }),
    )

    expect(failureOf(exit)).toMatchObject({
      _tag: 'InstallRefused',
      message: expect.stringContaining('1.2.0'),
    })
    expect(readdirSync(dir).sort()).toEqual(['1.0.0', '1.2.0', 'current'])
    expect(readlinkSync(path.join(dir, 'current'))).toBe('1.2.0')
    expect(readFileSync(path.join(plugins(), 'lock.json'), 'utf8')).toBe(
      lockBefore,
    )
    expect((await rowsOf('echo')).at(0)).toEqual(rowBefore)
    expect(notified).toEqual([])
  })

  it('across every run of upgrades, some failing at commit, the row, current, lock.json and the rollback directory agree', async () => {
    type State = {
      readonly row: {
        readonly version: string
        readonly from: string | null
        readonly migrated: boolean | null
      }
      // The version `current` and lock.json name.
      readonly disk: string
    }
    // A reference model: older is refused, the same is nothing, newer lands
    // on disk and, if it commits, moves the row; a move made while disk ran
    // ahead of the row cannot know what the worker migrated meanwhile.
    const model = (state: State, next: string, fails: boolean) =>
      next < state.row.version
        ? { outcome: 'InstallRefused', state }
        : next === state.row.version
          ? { outcome: 'ok', state }
          : fails
            ? { outcome: 'InstallFailed', state: { ...state, disk: next } }
            : {
                outcome: 'ok',
                state: {
                  row: {
                    version: next,
                    from: state.row.version,
                    migrated: state.disk !== state.row.version ? true : null,
                  },
                  disk: next,
                },
              }
    const built = new Map(
      ['1.0.0', '1.1.0', '1.2.0'].map((v) => [v, echo(v)] as const),
    )
    const bytes = (v: string) => {
      const p = built.get(v)
      if (p === undefined) throw new Error(`no fixture for ${v}`)
      return p
    }
    // Every three-step run (each two-step run is a prefix), with no failed
    // commit, or one at the first or second step so later steps retry it.
    const steps = ['1.1.0', '1.2.0']
    const runs = steps.flatMap((a) =>
      steps.flatMap((b) =>
        steps.flatMap((c) =>
          [null, 0, 1].map((failAt) => ({ run: [a, b, c], failAt })),
        ),
      ),
    )
    expect(runs).toHaveLength(24)
    // A failed 1.1.0, then 1.2.0 instead of the retry: disk ahead, not at.
    expect(runs).toContainEqual({ run: ['1.1.0', '1.2.0', '1.1.0'], failAt: 0 })

    for (const { run, failAt } of runs) {
      await db.execute(sql`truncate integration cascade`)
      data = mkdtempSync(path.join(tmpdir(), 'spaces-install-'))
      const dir = path.join(plugins(), 'echo')
      await install(bytes('1.0.0'))
      let state: State = {
        row: { version: '1.0.0', from: null, migrated: null },
        disk: '1.0.0',
      }
      for (const [i, next] of run.entries()) {
        const fails = i === failAt
        const label = `${run.join(' → ')}${failAt === null ? '' : ` failing step ${failAt + 1}`} at step ${i + 1}`
        const expected = model(state, next, fails)
        if (fails) await commitGate.refuse(next)
        const exit = await Effect.runPromiseExit(
          upgradePlugin({ ...bytes(next), trust }, { dataDir: data }),
        )
        await commitGate.open()
        expect(Exit.isSuccess(exit) ? 'ok' : failureOf(exit)._tag, label).toBe(
          expected.outcome,
        )
        state = expected.state

        const row = (await rowsOf('echo')).at(0)
        expect(
          {
            version: row?.version,
            from: row?.upgradedFrom,
            migrated: row?.upgradeMigrated,
          },
          label,
        ).toEqual(state.row)
        if (state.row.from !== null)
          expect(
            existsSync(path.join(dir, state.row.from, 'bundle.mjs')),
            label,
          ).toBe(true)
        expect(readlinkSync(path.join(dir, 'current')), label).toBe(state.disk)
        expect(lockJson(), label).toMatchObject({
          plugins: { echo: { version: state.disk } },
        })
      }
    }
    // Some ninety real installer runs: a ceiling for a loaded machine, not a pace.
  }, 60_000)

  it('refuses a plugin that is not installed', async () => {
    const exit = await Effect.runPromiseExit(
      upgradePlugin({ ...echo('1.0.0'), trust }, { dataDir: data }),
    )
    expect(failureOf(exit)).toMatchObject({
      _tag: 'InstallRefused',
      message: 'echo is not installed',
    })
    expect(existsSync(plugins())).toBe(false)
  })
})

describe('an uninstall whose commit fails', () => {
  beforeAll(async () => {
    await commitGate.create()
  })
  afterAll(async () => {
    await commitGate.drop()
  })

  it('leaves the files and lock.json the still-live row names', async () => {
    await install(echo('1.0.0'))
    await upgrade(echo('1.1.0'))
    const dir = path.join(plugins(), 'echo')
    const lockBefore = readFileSync(path.join(plugins(), 'lock.json'), 'utf8')
    await commitGate.refuse('1.1.0')
    try {
      const exit = await Effect.runPromiseExit(
        uninstallPlugin(
          { pluginId: 'echo', dropData: false },
          { dataDir: data },
        ),
      )
      expect(failureOf(exit)).toMatchObject({ _tag: 'InstallFailed' })
    } finally {
      await commitGate.open()
    }

    expect((await rowsOf('echo')).at(0)?.removedAt).toBeNull()
    expect(readdirSync(dir).sort()).toEqual(['1.0.0', '1.1.0', 'current'])
    expect(readFileSync(path.join(plugins(), 'lock.json'), 'utf8')).toBe(
      lockBefore,
    )
    // The retry, once commits go through, removes them.
    await uninstall('echo')
    expect(existsSync(dir)).toBe(false)
    expect(lockJson()).toMatchObject({ plugins: {} })
  })
})

describe('uninstall', () => {
  it('removes files and key, keeps the row and every source_ref, and a reinstall reuses the row', async () => {
    const { integrationId } = await install(echo('1.0.0'))
    const stored = await storeCredential({
      scope: 'workspace',
      provider: 'echo',
      kind: 'enrichment',
      secret: 'echo-key-000000000000',
      createdBy: FIXTURE_ACTOR.id,
    })
    const webhook = await storeCredential({
      scope: 'workspace',
      provider: 'echo:webhook',
      kind: 'webhook',
      secret: 'echo-webhook-secret-0000',
      createdBy: FIXTURE_ACTOR.id,
    })
    await db
      .update(integration)
      .set({ credentialId: stored.id, webhookCredentialId: webhook.id })
      .where(eq(integration.id, integrationId))
    // A record the plugin created.
    const { entityId } = await resolveEntity({
      kind: 'company',
      name: 'Echoed Co',
      keys: { domain: 'echoed.example' },
      source: { class: 'integration', ref: integrationId },
    })
    notified = []

    await uninstall('echo')

    expect(existsSync(path.join(plugins(), 'echo'))).toBe(false)
    expect(lockJson()).toEqual({ core: CORE_VERSION, plugins: {} })
    for (const held of [stored.id, webhook.id])
      expect(
        await db.select().from(credential).where(eq(credential.id, held)),
      ).toEqual([])
    const [row] = await rowsOf('echo')
    expect(row).toMatchObject({
      id: integrationId,
      enabled: false,
      credentialId: null,
      webhookCredentialId: null,
    })
    expect(row.removedAt).toBeInstanceOf(Date)
    const [born] = await db
      .select({ sourceClass: entity.sourceClass, sourceRef: entity.sourceRef })
      .from(entity)
      .where(eq(entity.id, entityId))
    expect(born).toEqual({
      sourceClass: 'integration',
      sourceRef: integrationId,
    })
    expect(await heard('echo')).toBe(true)

    const again = await install(echo('1.1.0'))
    expect(again.integrationId).toBe(integrationId)
    const rows = await rowsOf('echo')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      version: '1.1.0',
      enabled: true,
      removedAt: null,
      status: 'installing',
    })
  })

  it('drops plugin_<id> only when asked', async () => {
    const schema = pluginSchemaName('echo')
    const exists = async () =>
      (
        await db.execute<{ n: number }>(
          sql`select count(*)::int as n from information_schema.schemata where schema_name = ${schema}`,
        )
      ).rows[0]?.n
    await db.execute(
      sql`drop schema if exists ${sql.identifier(schema)} cascade`,
    )
    await db.execute(sql`create schema ${sql.identifier(schema)}`)

    await install(echo('1.0.0'))
    await uninstall('echo')
    expect(await exists()).toBe(1)

    await install(echo('1.0.0'))
    await uninstall('echo', true)
    expect(await exists()).toBe(0)
  })

  it('refuses a plugin that is not installed', async () => {
    const exit = await Effect.runPromiseExit(
      uninstallPlugin({ pluginId: 'echo', dropData: false }, { dataDir: data }),
    )
    expect(failureOf(exit)).toMatchObject({
      _tag: 'InstallRefused',
      message: 'echo is not installed',
    })
  })
})
