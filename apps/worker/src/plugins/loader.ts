import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import {
  Data,
  Effect,
  Option,
  Result,
  Schema,
  SchemaIssue,
  SchemaParser,
} from 'effect'
import { and, eq, isNull, notLike, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { integration } from '@spaces/db/schema'
import type { IntegrationManifest } from '@spaces/db/schema/integrations'
import { LOCK_FILE, bundleSha256, lockSchema } from '@spaces/core/plugins/lock'
import type { Lock } from '@spaces/core/plugins/lock'
import type { BoundIntegration } from '@spaces/core/writes/ports/binding'
import { dataDir } from '@spaces/core/writes/vault/key'
import {
  SDK_VERSION,
  decodeManifest,
  keyedProviderOf,
  satisfiesSdk,
} from '@spaces/sdk'
import type { Manifest, SettingsSchema } from '@spaces/sdk'
import { standInFor } from './fakes/switch'
import type { FakeProviders } from './fakes/switch'
import { resolvePluginImportsToHost } from './host-resolve'
import { migratePlugin } from './plugin-db'
import type { PluginDbOptions } from './plugin-db'

/**
 * Boot reconciliation: decides whether each plugin may run at all, before
 * any queue registers. `makePluginHost` wires what passes.
 *
 * - Discovers enabled `integration` rows, never a `core.*` row (a
 *   first-party channel, not a plugin) and never an uninstalled one
 *   (`removed_at`, kept for provenance). Rows are the intent: files with no
 *   row are ignored, a row with no files is degraded naming the path.
 * - Validates the manifest, the sdk range, the bundle sha against lock.json
 *   (no entry loads unpinned) and what `requires` asks of the row.
 * - Imports `bundle.mjs` with its bare imports resolved to the host's copies.
 * - Migrates a plugin that ships `migrations/` or uses `PluginDb` in its own
 *   schema, as the `plugin_runtime` role (`migratePlugin`), and answers an
 *   upgraded row's record: whether any file applied (`upgradeMigratedOf`).
 * - Marks `integration.status` with the reason in `last_error` and the
 *   manifest in `integration.manifest`, which web renders from — web never
 *   reads `/data` and never runs plugin code.
 * - Every failure degrades one plugin and the loop moves on; a plugin never
 *   stops the box. Idempotent: a row is written only when something changes.
 * - A tripped row (`enabled`, status `disabled`) is left exactly as it is and
 *   not loaded: only a reset of the row clears the breaker, never a boot.
 * - Runs on boot and on `plugin_changed` (`makePluginReloader`), for every
 *   row or for one plugin's (`only`).
 */

/** How much of a thrown message `last_error` keeps. */
export const REASON_MAX = 500

/** Why a plugin did not load — one sentence, the row's `last_error`. */
class Degraded extends Data.TaggedError('Degraded')<{
  readonly reason: string
}> {}

/** One plugin's outcome, and the line boot prints for it. */
export type Verdict = {
  readonly integrationId: string
  readonly id: string
  readonly status: 'enabled' | 'degraded' | 'disabled'
  readonly reason: string | null
  /** True when lock.json pins the bundle; null when the check was not reached. */
  readonly pinned: boolean | null
  readonly line: string
}

/** A lifecycle hook as the bundle exported it; the host checks what it returns. */
export type LoadedHook = () => unknown

/** A plugin that passed every step: what `makePluginHost` wires. */
export type LoadedPlugin = {
  readonly integrationId: string
  readonly row: BoundIntegration
  readonly manifest: Manifest
  /** The bundle's `manifest.settings`, which ConfigLive validates the row against. */
  readonly settings: SettingsSchema
  readonly jobs: { readonly [name: string]: unknown }
  readonly onEnable?: LoadedHook
  readonly onDisable?: LoadedHook
  /** A `provides: 'storage-source'` bundle's provider, unbuilt; `storageSourceFor` builds it. */
  readonly storageSource?: BundleEffect
  /** The bundle imported and the row bound; a wired plugin whose fingerprint changed is reloaded. */
  readonly fingerprint: string
}

export type Reconciled = {
  readonly verdicts: ReadonlyArray<Verdict>
  readonly loaded: ReadonlyArray<LoadedPlugin>
}

export type ReconcileOptions = {
  /** Defaults to `<dataDir()>/plugins`. */
  readonly pluginsRoot?: string
  /** One plugin's rows (its `capabilityId`) instead of every enabled row. */
  readonly only?: string
  /** The connection and role step 5 runs as; defaults to the db pool and `plugin_runtime`. */
  readonly pluginDb?: PluginDbOptions
  /** `SPACES_FAKE_PROVIDERS`: a plugin a fake stands in for needs no credential. */
  readonly fakes?: FakeProviders | null
}

export const pluginsRootDir = (): string => path.join(dataDir(), 'plugins')

export const truncate = (text: string): string =>
  text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text

/**
 * An error's whole outermost message, not `causeText`'s innermost line: a
 * plugin's error is worded by the plugin and shown on its page.
 */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The stored manifest is JSON — `integration.manifest`'s column type. */
const jsonRecord = Schema.Record(Schema.String, Schema.MutableJson)

const hook = Schema.declare(
  (value): value is LoadedHook => typeof value === 'function',
)

/** An Effect from a bundle: its `R` did not survive the import, so what it reaches is what the host provides. */
export type BundleEffect = Effect.Effect<unknown, unknown>

const bundleEffect = Schema.declare((value): value is BundleEffect =>
  Effect.isEffect(value),
)

/**
 * A settings struct as `defineManifest` holds it. The bundle's `effect` is
 * the host's (`resolvePluginImportsToHost`), so its schema is one of ours.
 */
const settingsSchema = Schema.declare(
  (value): value is SettingsSchema =>
    Schema.isSchema(value) && value.ast._tag === 'Objects',
)

/** What a bundle's default export must look like to be loaded at all. */
const pluginExport = Schema.Struct({
  default: Schema.Struct({
    manifest: Schema.Struct({ id: Schema.String, settings: settingsSchema }),
    jobs: Schema.Record(Schema.String, Schema.Unknown),
    onEnable: Schema.optional(hook),
    onDisable: Schema.optional(hook),
    storageSource: Schema.optional(bundleEffect),
  }),
})

type Row = typeof integration.$inferSelect

/** The real path, or the path as given when it does not resolve (a missing file is reported later). */
const realpathOr = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const lockIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** lock.json, or why it cannot be read. Absent is not an error: unpinned. */
const readLock = (pluginsRoot: string): Lock | Degraded => {
  const file = path.join(pluginsRoot, LOCK_FILE)
  if (!existsSync(file)) return { plugins: {} }
  try {
    const parsed = SchemaParser.decodeUnknownResult(lockSchema)(
      JSON.parse(readFileSync(file, 'utf8')),
    )
    if (Result.isSuccess(parsed)) return parsed.success
    return new Degraded({
      reason: `${file} is invalid: ${lockIssues(parsed.failure).issues.at(0)?.message ?? 'unreadable'}`,
    })
  } catch (error) {
    return new Degraded({ reason: truncate(`${file}: ${messageOf(error)}`) })
  }
}

type Checked = {
  readonly bundleUrl: string
  readonly manifest: Manifest
  readonly stored: IntegrationManifest
  readonly settings: SettingsSchema
  readonly jobs: { readonly [name: string]: unknown }
  readonly onEnable?: LoadedHook
  readonly onDisable?: LoadedHook
  readonly storageSource?: BundleEffect
  readonly pinned: boolean
  /** The migration files step 5 applied on this load. */
  readonly migrated: ReadonlyArray<string>
}

/**
 * Steps 2–4 for one row. Fails `Degraded`; on the way, hands the parsed
 * manifest to `onManifest` as soon as it validates, so a plugin degraded by a
 * later step still carries its manifest for web to show.
 */
const check = (
  row: Row,
  pluginsRoot: string,
  lock: Lock | Degraded,
  pluginDb: PluginDbOptions,
  fakes: FakeProviders | null,
  onManifest: (stored: IntegrationManifest) => void,
  onMigrated: (applied: ReadonlyArray<string>) => void,
) =>
  Effect.gen(function* () {
    const id = row.capabilityId
    // `current` resolved once: every file is read from one version directory,
    // and the import URL names it (see step 4).
    const current = path.join(pluginsRoot, id, 'current')
    const dir = realpathOr(current)
    const manifestFile = path.join(dir, 'manifest.json')
    const bundleFile = path.join(dir, 'bundle.mjs')

    // 2. locate
    for (const file of [manifestFile, bundleFile]) {
      if (!existsSync(file)) {
        return yield* new Degraded({
          reason: `plugin file missing: ${path.join(current, path.basename(file))}`,
        })
      }
    }

    // 3. validate — the manifest
    const raw = yield* Effect.try({
      try: (): unknown => JSON.parse(readFileSync(manifestFile, 'utf8')),
      catch: (error) =>
        new Degraded({
          reason: truncate(`manifest.json is not JSON: ${messageOf(error)}`),
        }),
    })
    const parsed = decodeManifest(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues.at(0)
      return yield* new Degraded({
        reason: truncate(
          `manifest.json is invalid: ${issue ? `${issue.path.map(String).join('.')}: ${issue.message}` : 'unreadable'}`,
        ),
      })
    }
    const manifest = parsed.data
    if (manifest.id !== id) {
      return yield* new Degraded({
        reason: `manifest.json names plugin ${manifest.id}, not ${id}`,
      })
    }
    const stored = Schema.decodeUnknownSync(jsonRecord)(raw)
    onManifest(stored)

    const sdk = satisfiesSdk(manifest.sdk, SDK_VERSION)
    if (!sdk.ok) return yield* new Degraded({ reason: sdk.reason })

    // 3. validate — the bundle against lock.json
    if (lock instanceof Degraded) return yield* lock
    const bytes = yield* Effect.try({
      try: () => readFileSync(bundleFile),
      catch: (error) =>
        new Degraded({
          reason: truncate(`${bundleFile}: ${messageOf(error)}`),
        }),
    })
    const entry = Object.hasOwn(lock.plugins, id) ? lock.plugins[id] : undefined
    const sha256 = bundleSha256(bytes)
    if (entry !== undefined && entry.sha256 !== sha256) {
      return yield* new Degraded({
        reason: 'bundle sha does not match lock.json',
      })
    }

    // 3. validate — what the manifest requires of the row. A provider fake
    // hands the job a key and an access token of its own, so it satisfies
    // the credential and the connection.
    const faked = standInFor(fakes, id) !== null
    if (manifest.requires?.credential && row.credentialId === null && !faked) {
      return yield* new Degraded({ reason: 'missing credential' })
    }
    // A keyed connection is each member's own: the row binds none.
    if (
      manifest.requires?.connection &&
      keyedProviderOf(manifest) === null &&
      row.connectionId === null &&
      !faked
    ) {
      return yield* new Degraded({ reason: 'missing connection' })
    }

    // 4. import — `import()` caches by URL for the life of the process, so the
    // URL is the version directory's real path plus the bytes' sha: a swapped
    // `current` or rewritten bundle is a new module, never the cached one.
    resolvePluginImportsToHost(pluginsRoot)
    const bundleUrl = `${pathToFileURL(bundleFile).href}?sha256=${sha256}`
    const mod: unknown = yield* Effect.tryPromise({
      try: () => import(/* @vite-ignore */ bundleUrl),
      catch: (error) =>
        new Degraded({
          reason: truncate(`bundle.mjs failed to import: ${messageOf(error)}`),
        }),
    })
    const exported = Schema.decodeUnknownOption(pluginExport)(mod)
    if (Option.isNone(exported)) {
      return yield* new Degraded({
        reason:
          'bundle.mjs has no definePlugin(…) default export with manifest, settings and jobs',
      })
    }
    const { jobs, onEnable, onDisable, storageSource } = exported.value.default
    const declared = Object.keys(manifest.jobs).sort()
    if (!isDeepStrictEqual(Object.keys(jobs).sort(), declared)) {
      return yield* new Degraded({
        reason: `bundle.mjs exports jobs [${Object.keys(jobs).sort().join(', ')}], manifest.json declares [${declared.join(', ')}]`,
      })
    }

    // 5. migrate — the plugin's own schema, journal and role, before any
    // queue can run a job against them.
    const migrationsDir = path.join(dir, 'migrations')
    const hasMigrations = existsSync(migrationsDir)
    const usesDb = Object.values(manifest.jobs).some((job) =>
      job.uses.includes('PluginDb'),
    )
    const migrated =
      hasMigrations || usesDb
        ? yield* migratePlugin(
            id,
            hasMigrations ? migrationsDir : null,
            pluginDb,
          ).pipe(
            // A refusal rolled the whole run back: nothing was applied.
            Effect.tapError(() => Effect.sync(() => onMigrated([]))),
            Effect.mapError(
              (error) => new Degraded({ reason: truncate(error.reason) }),
            ),
          )
        : null
    onMigrated(migrated?.applied ?? [])

    return {
      bundleUrl,
      manifest,
      stored,
      settings: exported.value.default.manifest.settings,
      jobs,
      ...(onEnable === undefined ? {} : { onEnable }),
      ...(onDisable === undefined ? {} : { onDisable }),
      ...(storageSource === undefined ? {} : { storageSource }),
      pinned: entry !== undefined,
      migrated: migrated?.applied ?? [],
    } satisfies Checked
  })

/**
 * The answer to the row's upgrade record: did any migration run since the
 * upgrade. Unknown until step 5 runs; true once any file applied, and never
 * back to false — the previous version can no longer read the schema.
 */
export const upgradeMigratedOf = (
  row: Pick<Row, 'upgradedFrom' | 'upgradeMigrated'>,
  migrated: ReadonlyArray<string> | null,
): boolean | null => {
  if (row.upgradedFrom === null || migrated === null) return row.upgradeMigrated
  return row.upgradeMigrated === true || migrated.length > 0
}

/** Write the row only when something the loader owns would change. */
const mark = (
  row: Row,
  next: {
    readonly status: 'enabled' | 'degraded'
    readonly lastError: string | null
    readonly manifest: IntegrationManifest | null
    /** The files step 5 applied; null when the load stopped before it. */
    readonly migrated: ReadonlyArray<string> | null
  },
) =>
  Effect.gen(function* () {
    const manifest = next.manifest ?? row.manifest
    const upgradeMigrated = upgradeMigratedOf(row, next.migrated)
    const unchanged =
      row.status === next.status &&
      row.lastError === next.lastError &&
      row.upgradeMigrated === upgradeMigrated &&
      isDeepStrictEqual(row.manifest, manifest)
    if (unchanged) return
    yield* Effect.tryPromise(() =>
      db
        .update(integration)
        .set({
          // A trip that committed after `row` was read stands: only a reset
          // takes a row out of the breaker's `disabled`.
          status: sql`case when ${integration.status} = 'disabled' then ${integration.status} else ${next.status}::integration_status end`,
          lastError: sql`case when ${integration.status} = 'disabled' then ${integration.lastError} else ${next.lastError} end`,
          manifest,
          upgradeMigrated,
        })
        .where(eq(integration.id, row.id)),
    )
  })

/**
 * Boot reconciliation over every enabled plugin row. Fails only if the
 * database cannot be read or written — the caller logs that and boots on.
 */
export const reconcilePlugins = Effect.fn('reconcilePlugins')(function* (
  options: ReconcileOptions = {},
) {
  const pluginsRoot = options.pluginsRoot ?? pluginsRootDir()
  const rows = yield* Effect.tryPromise(() =>
    db
      .select()
      .from(integration)
      .where(
        and(
          eq(integration.enabled, true),
          isNull(integration.removedAt),
          notLike(integration.capabilityId, 'core.%'),
          options.only === undefined
            ? undefined
            : eq(integration.capabilityId, options.only),
        ),
      )
      .orderBy(integration.capabilityId, integration.createdAt),
  )
  const lock = readLock(pluginsRoot)
  const pluginDb = options.pluginDb ?? {}
  const fakes = options.fakes ?? null

  const verdicts: Array<Verdict> = []
  const loaded: Array<LoadedPlugin> = []
  for (const row of rows) {
    if (row.status === 'disabled') {
      verdicts.push({
        integrationId: row.id,
        id: row.capabilityId,
        status: 'disabled',
        reason: row.lastError,
        pinned: null,
        line: `[plugins] ${row.capabilityId}: disabled — ${row.lastError ?? 'tripped'}; reset the row to re-enable it`,
      })
      continue
    }
    let stored: IntegrationManifest | null = null
    let migrated: ReadonlyArray<string> | null = null
    const outcome = yield* check(
      row,
      pluginsRoot,
      lock,
      pluginDb,
      fakes,
      (m) => {
        stored = m
      },
      (applied) => {
        migrated = applied
      },
    ).pipe(Effect.result)
    if (outcome._tag === 'Success') {
      const ok = outcome.success
      yield* mark(row, {
        status: 'enabled',
        lastError: null,
        manifest: ok.stored,
        migrated,
      })
      const bound: BoundIntegration = {
        id: row.id,
        capabilityId: row.capabilityId,
        config: row.config,
        credentialId: row.credentialId,
        connectionId: row.connectionId,
      }
      loaded.push({
        integrationId: row.id,
        row: bound,
        fingerprint: JSON.stringify({ bundle: ok.bundleUrl, row: bound }),
        manifest: ok.manifest,
        settings: ok.settings,
        jobs: ok.jobs,
        ...(ok.onEnable === undefined ? {} : { onEnable: ok.onEnable }),
        ...(ok.onDisable === undefined ? {} : { onDisable: ok.onDisable }),
        ...(ok.storageSource === undefined
          ? {}
          : { storageSource: ok.storageSource }),
      })
      verdicts.push({
        integrationId: row.id,
        id: row.capabilityId,
        status: 'enabled',
        reason: null,
        pinned: ok.pinned,
        line: `[plugins] ${row.capabilityId} ${ok.manifest.version}: enabled${ok.pinned ? '' : ' (unpinned: no lock.json entry)'}${ok.migrated.length === 0 ? '' : `; migrated ${ok.migrated.join(', ')}`}`,
      })
    } else {
      const reason = outcome.failure.reason
      yield* mark(row, {
        status: 'degraded',
        lastError: reason,
        manifest: stored,
        migrated,
      })
      verdicts.push({
        integrationId: row.id,
        id: row.capabilityId,
        status: 'degraded',
        reason,
        pinned: null,
        line: `[plugins] ${row.capabilityId}: degraded — ${reason}`,
      })
    }
  }
  return { verdicts, loaded } satisfies Reconciled
})
