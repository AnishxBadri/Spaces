import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { Option, Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import type { ProviderId } from '@spaces/core/providers/registry'
import type { Manifest } from '@spaces/sdk'
import { productsOf, providerOfPlugin } from '#web/lib/connections/products'
import { setupStepsOf } from '#web/lib/connections/setup-settings'
import type { SetupSettingsStep } from '#web/lib/connections/setup-settings'
import {
  manifestOf,
  pluginPageFormOf,
  settingsElsewhereOf,
} from '#web/lib/integrations/ledger'
import { REPO_PLUGINS } from './fakes/enrichers'

/**
 * Every setting an installed plugin's manifest declares has a page that
 * edits it. A bundled plugin's are its provider's Set up tab
 * (`SETUP_SETTINGS`); any other plugin's are its own page's generic form.
 * A key an account page or the Enrichment page owns counts there.
 * - Read from each plugin's built `dist/manifest.json`, the stored form web
 *   renders from; a plugin with no build fails rather than passing empty.
 */

/**
 * Settings no page edits yet, each by name: the list job's folder on the
 * two storage sources, a demo job's input. A key here that a page does edit
 * fails too, so the list only shrinks.
 */
const NO_PAGE_YET: { readonly [pluginId: string]: ReadonlyArray<string> } = {
  'google-drive': ['folderId'],
  box: ['folderId'],
}

const readKeys = Schema.decodeUnknownOption(
  Schema.Struct({
    properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
)

const declaredKeys = (manifest: Manifest): ReadonlyArray<string> =>
  Object.keys(Option.getOrNull(readKeys(manifest.settings))?.properties ?? {})

/** The keys some page edits, given a provider's Set up steps. */
const editedKeys = (
  manifest: Manifest,
  stepsOf: (provider: ProviderId) => ReadonlyArray<SetupSettingsStep>,
): ReadonlyArray<string> => {
  const elsewhere = settingsElsewhereOf(manifest)
  const provider = providerOfPlugin(manifest.id)
  if (provider === null) {
    const form = pluginPageFormOf(manifest)
    return [...elsewhere, ...(form.ok ? form.fields.map((f) => f.key) : [])]
  }
  const product = productsOf(provider).find(
    (p) => p.entry.plugin === manifest.id,
  )?.product
  return [
    ...elsewhere,
    ...stepsOf(provider)
      .filter((step) => step.product === product)
      .flatMap((step) => step.rows.map((r) => r.key)),
  ]
}

const uncovered = (
  manifest: Manifest,
  stepsOf: (provider: ProviderId) => ReadonlyArray<SetupSettingsStep>,
): ReadonlyArray<string> => {
  const edited = editedKeys(manifest, stepsOf)
  return declaredKeys(manifest).filter((key) => !edited.includes(key))
}

const installed = readdirSync(REPO_PLUGINS, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('_'))
  .map((e) => e.name)

const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const manifestAt = (id: string): Manifest => {
  const file = path.join(REPO_PLUGINS, id, 'dist', 'manifest.json')
  if (!existsSync(file)) throw new Error(`${id} has no build: ${file}`)
  const manifest = manifestOf(readJson(readFileSync(file, 'utf8')))
  if (manifest === null) throw new Error(`${id}'s manifest does not decode`)
  return manifest
}

describe('every installed plugin setting has a settings page', () => {
  it('finds the installed plugins', () => {
    expect(installed).toEqual(
      expect.arrayContaining(['gmail', 'google-drive', 'box', 'apollo']),
    )
  })

  it.each(installed)('%s: each declared setting is edited somewhere', (id) => {
    const manifest = manifestAt(id)
    expect(uncovered(manifest, setupStepsOf)).toEqual(NO_PAGE_YET[id] ?? [])
  })

  it('a plugin page draws every setting it does not leave to another page', () => {
    for (const id of installed.filter((i) => providerOfPlugin(i) === null)) {
      const form = pluginPageFormOf(manifestAt(id))
      expect(form.ok ? null : form.reason, id).toBeNull()
    }
  })

  it('fails when the Drive file picker step is gone', () => {
    expect(uncovered(manifestAt('google-drive'), () => [])).toEqual([
      'folderId',
      'pickerApiKey',
      'pickerAppId',
    ])
  })
})
