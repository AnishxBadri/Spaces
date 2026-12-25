import type { FetchLike } from '@spaces/core/writes/ports/http'

/**
 * `SPACES_FAKE_PROVIDERS=1`: plugins whose provider has an in-repo fake talk
 * to it instead of the network, and run with no key configured. The dev and
 * demo environment; never on in production by accident, because the fakes
 * are found in the workspace and the image has none.
 *
 * - Off (anything but `1`), `loadFakeProviders` returns null and never
 *   imports the fakes, so the live path cannot reach one.
 * - `standInFor` is the one question the loader (the `requires.credential`
 *   and `requires.connection` checks) and the grant (Http, Secrets) ask.
 */
export const FAKE_PROVIDERS_ENV = 'SPACES_FAKE_PROVIDERS'

/**
 * `SPACES_FAKE_WORLD=<file>`, read only with the flag above on: the mailbox,
 * calendar, recorder and Drive start empty and take what happens to them
 * from that world file, line by line as each comes due.
 */
export const FAKE_WORLD_ENV = 'SPACES_FAKE_WORLD'

/**
 * What a fake gives one plugin: its Http transport, a key for an unkeyed
 * row, and the OAuth access token `Secrets.accessToken()` hands out.
 */
export type StandIn = {
  readonly fetch: FetchLike
  readonly secret: string
  readonly accessToken: string
}

export type FakeProviders = {
  /**
   * Null when this plugin's provider has no fake: it runs live. `account`
   * is the connection's address, for a fake that holds one per account.
   */
  readonly standIn: (
    pluginId: string,
    account?: string | null,
  ) => StandIn | null
}

export const fakeProvidersOn = (
  env: Readonly<Record<string, string | undefined>>,
): boolean => env[FAKE_PROVIDERS_ENV] === '1'

/** The fakes when the flag is on; null, with nothing imported, when it is off. */
export const loadFakeProviders = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<FakeProviders | null> => {
  if (!fakeProvidersOn(env)) return null
  const { cassetteProviders } = await import('./registry')
  const file = env[FAKE_WORLD_ENV]
  if (file === undefined || file === '') return cassetteProviders()
  const { worldFeedFrom } = await import('#web/lib/fakes/world')
  return cassetteProviders(undefined, { world: await worldFeedFrom(file) })
}

/** The fake standing in for `pluginId`, as `account` sees it, or null — the live provider. */
export const standInFor = (
  fakes: FakeProviders | null | undefined,
  pluginId: string,
  account: string | null = null,
): StandIn | null => fakes?.standIn(pluginId, account) ?? null
