import { existsSync, realpathSync } from 'node:fs'
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Plugin as VitePlugin, UserConfig } from 'vite'
import { toManifestJson } from '../manifest.ts'
import type { Plugin } from '../plugin.ts'

/**
 * The plugin build: one `vite build --ssr` config that every plugin package
 * reuses (vite is the one bundler), with a plugin package's `vite.config.ts`
 * being
 *
 *   export default pluginBuildConfig()
 *
 * It writes into `dist/`:
 *
 * - `bundle.mjs` — the plugin's code in one ESM file, every third-party
 *   dependency it has inlined, and exactly two bare imports left for the
 *   host to resolve: `effect` and `@spaces/sdk` (plus `node:*`). A plugin
 *   never ships its own Effect or its own copy of the SDK — two copies of
 *   the SDK's service tags in one process is "service not found" at best —
 *   so those two are the host's, resolved to its copies by the loader.
 * - `manifest.json` — the bundle's `default.manifest` through
 *   `toManifestJson`: settings as JSON Schema, read by `decodeManifest`,
 *   so a build that would write a manifest the loader refuses fails here.
 *   The manifest is read from the bundle it describes, not from a second
 *   entry, so the two cannot disagree.
 * - `migrations/*.sql` — the package's own `migrations/` copied as is. The
 *   loader applies them in lexical order in schema `plugin_<id>` against the
 *   plugin's own journal; the packer puts them in the tarball.
 */

/** The bare specifiers a plugin bundle leaves to the host. */
export const HOST_PACKAGES = ['effect', '@spaces/sdk'] as const

const isHostImport = (id: string): boolean =>
  id.startsWith('node:') ||
  HOST_PACKAGES.some((pkg) => id === pkg || id.startsWith(`${pkg}/`))

export type PluginBuildOptions = {
  /** The module whose default export is `definePlugin(…)`. */
  readonly entry?: string
  /** Where bundle.mjs and manifest.json land. */
  readonly outDir?: string
}

const isPlugin = (value: unknown): value is Plugin =>
  typeof value === 'object' &&
  value !== null &&
  'manifest' in value &&
  'jobs' in value

/** Writes manifest.json beside bundle.mjs once the bundle is on disk. */
const emitManifest = (): VitePlugin => {
  let outDir = 'dist'
  return {
    name: 'spaces-plugin-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async writeBundle() {
      const bundle = path.join(outDir, 'bundle.mjs')
      // A cache-busting query: a second build in one process (a test, a
      // watch) must read the bundle it just wrote, not the module node
      // cached the first time.
      const mod: unknown = await import(
        `${pathToFileURL(bundle).href}?t=${Date.now()}`
      )
      const plugin =
        typeof mod === 'object' && mod !== null && 'default' in mod
          ? mod.default
          : undefined
      if (!isPlugin(plugin)) {
        throw new Error(
          `${bundle} has no definePlugin(…) default export — the entry must \`export default definePlugin({ manifest, jobs })\``,
        )
      }
      const json = toManifestJson(plugin.manifest)
      await writeFile(
        path.join(outDir, 'manifest.json'),
        `${JSON.stringify(json, null, 2)}\n`,
      )
    },
  }
}

/**
 * The build half of the plugin fence (a plugin imports `@spaces/sdk` only):
 * every module the bundle inlines is the plugin's own source or a
 * third-party package under a `node_modules/`. The lint zone sees static
 * import declarations; this sees whatever reached the bundler — a dynamic
 * import, a `require`, a relative climb, an absolute path or a workspace
 * package, which resolves to its real path outside any `node_modules/`.
 */
const ownModulesOnly = (): VitePlugin => {
  let root = '.'
  return {
    name: 'spaces-plugin-fence',
    apply: 'build',
    configResolved(config) {
      // Module ids are real paths, so the root must be one too.
      root = realpathSync(config.root)
    },
    buildEnd(error) {
      if (error !== undefined) return
      const own = (id: string) => {
        const rel = path.relative(root, id.replace(/[?#].*$/, ''))
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
      }
      const foreign = [...this.getModuleIds()].filter(
        (id) =>
          path.isAbsolute(id) &&
          !id.split(/[\\/]/).includes('node_modules') &&
          !own(id),
      )
      if (foreign.length > 0)
        this.error(
          `A plugin bundles only its own modules and third-party packages — it imports @spaces/sdk, never core, db or another plugin (docs/spec-plugin-sdk.md §2). Outside ${root}: ${foreign.join(', ')}`,
        )
    },
  }
}

/** Copies the package's `migrations/*.sql` into `<outDir>/migrations/`. */
const copyMigrations = (): VitePlugin => {
  let root = '.'
  let outDir = 'dist'
  return {
    name: 'spaces-plugin-migrations',
    apply: 'build',
    configResolved(config) {
      root = config.root
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async writeBundle() {
      const from = path.join(root, 'migrations')
      if (!existsSync(from)) return
      const files = (await readdir(from)).filter((f) => f.endsWith('.sql'))
      if (files.length === 0) return
      const to = path.join(outDir, 'migrations')
      await mkdir(to, { recursive: true })
      for (const file of files.sort()) {
        await copyFile(path.join(from, file), path.join(to, file))
      }
    },
  }
}

export const pluginBuildConfig = (
  options: PluginBuildOptions = {},
): UserConfig => ({
  // Everything a plugin imports is bundled except the host's three.
  ssr: { noExternal: true },
  build: {
    ssr: options.entry ?? 'src/index.ts',
    outDir: options.outDir ?? 'dist',
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    sourcemap: false,
    rollupOptions: {
      external: isHostImport,
      output: { format: 'esm', entryFileNames: 'bundle.mjs' },
    },
  },
  // An inline worker is bundled by a build of its own, which the top-level
  // plugins do not reach.
  worker: { plugins: () => [ownModulesOnly()] },
  plugins: [ownModulesOnly(), emitManifest(), copyMigrations()],
})
