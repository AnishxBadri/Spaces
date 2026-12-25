import { PROVIDER_IDS } from '@spaces/core/providers/registry'
import type { ProviderId } from '@spaces/core/providers/registry'

/**
 * A connection is per product: Drive, Calendar and Gmail each carry
 * their own consent under the one Google client; Box is its own product.
 * Client-safe data, read by the start route and the Connect control.
 * - `plugin` is the plugin's manifest id, as the plugin registry carries it
 *   (`google-calendar`), and the `ProviderScope.plugin` whose scopes the
 *   product may ask for, beside core's own (`plugin: null`). A product's
 *   consent screen never lists another product's scopes.
 * - The product key (`calendar`) is stored on each connection row; it is
 *   not the plugin id and never renamed.
 * - `base` is what Connect asks for when no scopes are named.
 */

/** The settings page an account is listed on, by the job its product does. */
export const ACCOUNT_JOBS = [
  'email-calendar',
  'files',
  'meeting-notes',
] as const
export type AccountJob = (typeof ACCOUNT_JOBS)[number]

export const JOB_PAGE = {
  'email-calendar': '/settings/email-calendar',
  files: '/settings/files',
  'meeting-notes': '/settings/meeting-notes',
} as const satisfies Record<AccountJob, string>

export type ProductEntry = {
  readonly label: string
  /** The label under its provider's group: `Drive` under Google. */
  readonly name: string
  /** What an account is used for, as its row says it: `Mail · Calendar`. */
  readonly word: string
  readonly job: AccountJob
  readonly plugin: string
  readonly base: ReadonlyArray<string>
}

export const PRODUCTS = {
  // In the order an account page lists them: Mail, Calendar, then Drive.
  google: {
    gmail: {
      label: 'Gmail',
      name: 'Gmail',
      word: 'Mail',
      job: 'email-calendar',
      plugin: 'gmail',
      base: ['openid', 'email', 'gmail.readonly', 'gmail.send'],
    },
    calendar: {
      label: 'Google Calendar',
      name: 'Calendar',
      word: 'Calendar',
      job: 'email-calendar',
      plugin: 'google-calendar',
      base: ['openid', 'email', 'calendar.events.readonly'],
    },
    drive: {
      label: 'Google Drive',
      name: 'Drive',
      word: 'Drive',
      job: 'files',
      plugin: 'google-drive',
      base: ['openid', 'email', 'drive.file'],
    },
  },
  box: {
    box: {
      label: 'Box',
      name: 'Box',
      word: 'Box',
      job: 'files',
      plugin: 'box',
      base: ['root_readonly'],
    },
  },
} as const satisfies Record<ProviderId, Record<string, ProductEntry>>

export function productOf(
  provider: ProviderId,
  product: string,
): ProductEntry | null {
  const products: Readonly<Record<string, ProductEntry>> = PRODUCTS[provider]
  return Object.hasOwn(products, product) ? products[product] : null
}

/** A provider's products in registry order, with their ids. */
export function productsOf(
  provider: ProviderId,
): Array<{ readonly product: string; readonly entry: ProductEntry }> {
  const products: Readonly<Record<string, ProductEntry>> = PRODUCTS[provider]
  return Object.entries(products).map(([product, entry]) => ({
    product,
    entry,
  }))
}

/**
 * The plugins every image ships and boot installs: one per product. They
 * never appear in the Plugins ledger, the catalogue or its nav count, and
 * cannot be uninstalled; a provider's page switches each use on and off.
 */
export const BUNDLED_PLUGINS: ReadonlyArray<string> = PROVIDER_IDS.flatMap(
  (provider) => productsOf(provider).map((p) => p.entry.plugin),
)

export function isBundledPlugin(pluginId: string): boolean {
  return BUNDLED_PLUGINS.includes(pluginId)
}

/** The provider whose page a bundled plugin is switched on from; null for any other plugin. */
export function providerOfPlugin(pluginId: string): ProviderId | null {
  return (
    PROVIDER_IDS.find((provider) =>
      productsOf(provider).some((p) => p.entry.plugin === pluginId),
    ) ?? null
  )
}

/** The provider and product a bundled plugin syncs; null for any other plugin. */
export function productOfPlugin(
  pluginId: string,
): { readonly provider: ProviderId; readonly product: string } | null {
  for (const provider of PROVIDER_IDS) {
    const found = productsOf(provider).find((p) => p.entry.plugin === pluginId)
    if (found !== undefined) return { provider, product: found.product }
  }
  return null
}

/** The settings page a product's accounts are listed on; where a dance with no return lands. */
export function productPage(provider: ProviderId, product: string): string {
  const entry = productOf(provider, product)
  return JOB_PAGE[entry?.job ?? 'email-calendar']
}

/**
 * The start route a Connect control navigates to. With `scopes` (what
 * `hasScopes` named missing) it grows the held connection; with `returnTo`
 * the dance ends back on that path; with `account` the provider is asked to
 * preselect that address, so a product added from an account page lands on
 * the same account.
 */
export function connectHref(
  provider: ProviderId,
  product: string,
  scopes: ReadonlyArray<string> = [],
  returnTo: string | null = null,
  account: string | null = null,
): string {
  const query = new URLSearchParams({ product })
  if (scopes.length > 0) query.set('scopes', scopes.join(','))
  if (returnTo !== null) query.set('return', returnTo)
  if (account !== null) query.set('account', account)
  return `/api/connections/${provider}/start?${query.toString()}`
}
