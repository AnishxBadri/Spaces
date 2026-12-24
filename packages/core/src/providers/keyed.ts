/**
 * Providers a member connects by pasting their own key rather than through
 * an OAuth dance: no client, no scopes, no refresh. Pure data,
 * client-safe; the key becomes an `account_connection` row like a grant.
 * - `product` is stored on the row; `plugin` is the manifest id whose
 *   schedule jobs run once per such connection.
 * - `api` is where core checks the key and lists folders when the person
 *   pastes it and ticks folders — never plugin code, which runs only in the
 *   worker.
 */

export type KeyedProviderEntry = {
  readonly label: string
  readonly product: string
  readonly plugin: string
  readonly api: string
  /** What a key looks like, for the field's placeholder. */
  readonly keyHint: string
  /** The header the key goes in: `authorization` carries it as a bearer token. */
  readonly keyHeader: 'authorization' | 'x-api-key'
  /**
   * How a pasted key is checked, and whose account it is.
   * - `owner`: a path answering `{ email }`, the key's own account.
   * - `probe`: the provider never says whose a key is, so a 200 from this
   *   path proves the key and the member's sign-in address names the account.
   */
  readonly check: { readonly owner: string } | { readonly probe: string }
  /**
   * Where the member's folders are listed, each a share decision; null for a
   * provider with none, where everything the key reads is shared.
   */
  readonly folders: string | null
  /** Whether the provider holds typed notes a member may opt into. */
  readonly typedNotes: boolean
}

export const KEYED_PROVIDERS = {
  granola: {
    label: 'Granola',
    product: 'notes',
    plugin: 'granola',
    api: 'https://public-api.granola.ai/v1',
    keyHint: 'grn_…',
    keyHeader: 'authorization',
    check: { owner: '/me' },
    folders: '/folders',
    typedNotes: true,
  },
  fathom: {
    label: 'Fathom',
    product: 'notes',
    plugin: 'fathom',
    api: 'https://api.fathom.ai/external/v1',
    keyHint: 'from Fathom → API Access',
    keyHeader: 'x-api-key',
    check: { probe: '/meetings' },
    folders: null,
    typedNotes: false,
  },
} as const satisfies Record<string, KeyedProviderEntry>

export type KeyedProviderId = keyof typeof KEYED_PROVIDERS

export const KEYED_PROVIDER_IDS: ReadonlyArray<KeyedProviderId> = [
  'granola',
  'fathom',
]

export function isKeyedProvider(value: string): value is KeyedProviderId {
  return Object.hasOwn(KEYED_PROVIDERS, value)
}
