import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { afterAll, describe, expect, it } from 'vitest'
import { pluginBuildConfig } from './index.ts'

/**
 * The build half of the plugin fence: whatever spelling reaches it — a
 * dynamic import, a relative climb, an absolute path — a module from
 * elsewhere in the workspace is refused when it would be bundled. The lint
 * zone sees only static import declarations.
 *
 * Each case builds a one-file plugin in a scratch directory inside this
 * package, so its bundle's bare `effect` resolves as a plugin's does.
 */
const sdkRoot = fileURLToPath(new URL('../../', import.meta.url))
// Source outside the plugin and outside node_modules. The sdk's own keeps
// the test's inputs inside this package; core's would be refused the same.
const foreignSource = fileURLToPath(new URL('../version.ts', import.meta.url))
const scratch: Array<string> = []

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

const PLUGIN = `
import { Schema } from 'effect'
export default {
  manifest: {
    manifestVersion: 1, id: 'leaky', version: '1.0.0', sdk: '^2.0',
    name: 'Leaky', description: 'Reaches past the sdk.',
    settings: Schema.Struct({}), jobs: {},
  },
  jobs: {},
}
`

const buildPlugin = async (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(sdkRoot, '.fence-'))
  scratch.push(root)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    writeFileSync(path.join(root, name), text)
  }
  await build({
    ...pluginBuildConfig(),
    root,
    configFile: false,
    logLevel: 'silent',
  })
}

const relativeToForeign = (from: string) =>
  path.relative(from, foreignSource).split(path.sep).join('/')

describe('the plugin build fence', () => {
  it('builds a plugin whose modules are its own', async () => {
    await expect(
      buildPlugin({
        'src/index.ts': `export * from './plugin.ts'\nexport { default } from './plugin.ts'\n`,
        'src/plugin.ts': PLUGIN,
      }),
    ).resolves.toBeUndefined()
  })

  it.each([
    [
      'a dynamic import',
      (src: string) =>
        `export const leak = () => import('${relativeToForeign(src)}')\n`,
    ],
    [
      'a relative climb',
      (src: string) =>
        `import { SDK_VERSION } from '${relativeToForeign(src)}'\nexport const leak = SDK_VERSION\n`,
    ],
    [
      'an absolute path',
      () =>
        `import { SDK_VERSION } from '${foreignSource}'\nexport const leak = SDK_VERSION\n`,
    ],
  ])('refuses %s past the plugin, to the sdk source', async (_, line) => {
    const root = path.join(sdkRoot, 'placeholder')
    await expect(
      buildPlugin({
        'src/index.ts': `${line(path.join(root, 'src'))}${PLUGIN}`,
      }),
    ).rejects.toThrow(
      /A plugin bundles only its own modules.*sdk\/src\/version\.ts/s,
    )
  })

  it('refuses foreign source reached through an inline worker', async () => {
    await expect(
      buildPlugin({
        'src/index.ts': `import Leak from './leak.ts?worker&inline'\nexport const leak = Leak\n${PLUGIN}`,
        'src/leak.ts': `import { SDK_VERSION } from '${foreignSource}'\nconsole.log(SDK_VERSION)\n`,
      }),
    ).rejects.toThrow(
      /A plugin bundles only its own modules.*sdk\/src\/version\.ts/s,
    )
  })
})
