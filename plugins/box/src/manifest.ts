import { Schema } from 'effect'
import { defineManifest } from '@spaces/sdk'

/**
 * Box's manifest: a storage source.
 * - `provides: 'storage-source'`, so `definePlugin` requires the provider
 *   and no job may use Facts or Ai — it delivers bytes and never files them.
 * - The connection asks `root_readonly` at install: Box has no per-file
 *   grant, so the read half reads what the account can see. The write half
 *   needs `root_readwrite`, asked for when a binding pushes, never at
 *   install — as Drive asks `drive.readonly` only at bind time.
 * - No jobs: core drives the provider for the folders bound per record.
 * - `sdk: '^2.0'`: settings are an Effect schema.
 */
export const manifest = defineManifest({
  manifestVersion: 1,
  id: 'box',
  version: '0.1.1',
  sdk: '^2.0',
  name: 'Box',
  roles: ['files'],
  description:
    'Reads and writes Box: resolves pasted links, lists folders and fetches files, reading Box Notes as text; reports what changed from Box’s events stream, by Box’s own etag, never by a hash; creates folders, uploads files and moves or renames them for a binding that pushes.',
  requires: { connection: { provider: 'box', scopes: ['root_readonly'] } },
  provides: 'storage-source',
  settings: Schema.Struct({}),
  jobs: {},
})
