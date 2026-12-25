import { Schema } from 'effect'
import { defineManifest } from '@spaces/sdk'

/**
 * Fathom's manifest: a keyed recorder.
 * - `requires.connection.key`: each member pastes their own Fathom key on
 *   You → Meeting notes, and the host runs `sync` once per member's
 *   connection, with that member's opt-ins.
 * - One `schedule` job about every 15 minutes, polling from its cursor.
 * - `uses` is a syncer's grant: the key (Secrets), the provider (Http), the
 *   recorder lane (Content) and Log — never Facts, Identity or Ai.
 * - `sdk: '^2.0'`: settings are an Effect schema.
 */
export const manifest = defineManifest({
  manifestVersion: 1,
  id: 'fathom',
  version: '0.1.0',
  sdk: '^2.0',
  name: 'Fathom',
  roles: ['meeting-notes'],
  description:
    "Adds each member's Fathom recordings to the meetings they recorded: the summary as the write-up and a link back to Fathom. A member pastes their own Fathom key; every meeting with somebody from outside that the key reads is shared, a meeting among the team alone is never fetched, and the transcript is fetched only when the member opts in.",
  requires: { connection: { provider: 'fathom', key: true } },
  settings: Schema.Struct({}),
  jobs: {
    sync: {
      trigger: 'schedule',
      schedule: '*/15 * * * *',
      uses: ['Secrets', 'Http', 'Content', 'Log'],
    },
  },
})
