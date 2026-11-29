import type { ProviderId } from '@spaces/core/providers/registry'

/**
 * The bundled plugins' manifest settings a provider's Set up tab edits, as
 * data: the tab draws each step from it and the settings-pages guard reads
 * it, so a setting with no page fails a test rather than a user.
 * - Each value is stored on the plugin's own `integration.config` under its
 *   manifest key, where the plugin and the host already read it.
 * - Client-safe: no server import.
 */

export type SetupSettingRow = {
  /** The manifest setting's key. */
  readonly key: string
  readonly label: string
  /**
   * `secret` never comes back to the page once saved: the row reads
   * `●●●● set <day>` with Replace. `project-number` defaults an empty value
   * to the Cloud project number the OAuth client id starts with.
   */
  readonly kind: 'secret' | 'project-number'
}

export type SetupSettingsStep = {
  /** The product whose bundled plugin holds the settings. */
  readonly product: string
  readonly title: string
  readonly rows: ReadonlyArray<SetupSettingRow>
  /** The step's one line, with the console page it points at. */
  readonly note: {
    readonly text: string
    readonly href: string
    readonly link: string
  }
}

export const SETUP_SETTINGS = {
  google: [
    {
      product: 'drive',
      title: 'Drive file picker',
      rows: [
        { key: 'pickerApiKey', label: 'Picker API key', kind: 'secret' },
        { key: 'pickerAppId', label: 'Picker app id', kind: 'project-number' },
      ],
      note: {
        text: 'The key is used in the browser: restrict it to this site and the Google Picker API.',
        href: 'https://console.cloud.google.com/apis/credentials',
        link: 'Credentials ›',
      },
    },
  ],
  box: [],
} as const satisfies Record<ProviderId, ReadonlyArray<SetupSettingsStep>>

/** A provider's steps, typed wide so a caller can look one up by product. */
export function setupStepsOf(
  provider: ProviderId,
): ReadonlyArray<SetupSettingsStep> {
  return SETUP_SETTINGS[provider]
}

/** The config key beside a secret setting that dates its last save. */
export function setAtKey(key: string): string {
  return `${key}SetAt`
}

/**
 * The Cloud project number a Google OAuth client id starts with
 * (`123456789012-abc.apps.googleusercontent.com`); null for any other shape.
 */
export function projectNumberOf(clientId: string | null): string | null {
  return /^(\d+)-/.exec(clientId ?? '')?.[1] ?? null
}
