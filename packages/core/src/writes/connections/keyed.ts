import { Effect, Option, Redacted, Schema } from 'effect'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '@spaces/db'
import { accountConnection, user } from '@spaces/db/schema'
import { emailString } from '../../attributes/registry'
import { readRecorderSettings, recorderSettingsJson } from '../../json'
import type { RecorderSettings } from '../../json'
import { KEYED_PROVIDERS, KEYED_PROVIDER_IDS } from '../../providers/keyed'
import type { KeyedProviderId } from '../../providers/keyed'
import { removeConnectionRecordings } from '../interactions/recorded-note'
import type { FetchLike } from '../ports/http'
import { encryptBundle } from './bundle'
import { forgetConnection } from './list'
import { accessTokenFor } from './token'

/**
 * A personal connection made from a key the member pastes: a recorder's
 * on You → Meeting notes. The key is an `account_connection` row — `api_key`
 * bundle under the connection AAD, no expiry, no scopes — so it lists
 * beside the OAuth accounts and `accessTokenFor` hands it to the plugin.
 * - Pasting it asks the provider whose key it is, or, for a provider that
 *   never says, proves the key and files it under the member's own address;
 *   a refused key writes nothing.
 * - The folder ticks and the two opt-ins are `settings`; the folders are
 *   listed from the provider with the member's own key, where it has any.
 * - Disconnect removes every recorded note the connection's runs wrote, then
 *   the row. There is no provider revoke: the key is the member's own.
 */

/** The provider refused the key. */
export class KeyRefused extends Schema.TaggedError<KeyRefused>()('KeyRefused', {
  message: Schema.String,
}) {}

/** The provider could not be asked; nothing changed. */
export class KeyedProviderUnavailable extends Schema.TaggedError<KeyedProviderUnavailable>()(
  'KeyedProviderUnavailable',
  { status: Schema.NullOr(Schema.Number), message: Schema.String },
) {}

/** Not the member's connection, or not a keyed one; one answer for both. */
export class KeyedConnectionNotFound extends Schema.TaggedError<KeyedConnectionNotFound>()(
  'KeyedConnectionNotFound',
  { message: Schema.String },
) {}

export type KeyedOptions = {
  /** The provider's transport; the network when absent. */
  readonly fetch?: FetchLike
}

const networkFetch: FetchLike = (url, init) =>
  fetch(url, { method: init.method, headers: init.headers })

/**
 * The provider's `/me` answer: the account a key belongs to.
 * Exported for its characterisation table.
 */
export const keyedOwner = Schema.Struct({ email: emailString })

/** The provider's `/folders` answer. Exported for its characterisation table. */
export const keyedFolders = Schema.Struct({
  folders: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isMinLength(1)),
      name: Schema.String,
    }),
  ),
})

/** One read with the key; its JSON, or why not. */
const read = Effect.fn('keyed.read')(function* (
  provider: KeyedProviderId,
  path: string,
  key: string,
  options: KeyedOptions,
): Effect.fn.Return<unknown, KeyRefused | KeyedProviderUnavailable> {
  const entry = KEYED_PROVIDERS[provider]
  const response = yield* Effect.tryPromise({
    try: () =>
      (options.fetch ?? networkFetch)(`${entry.api}${path}`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(entry.keyHeader === 'authorization'
            ? { authorization: `Bearer ${key}` }
            : { [entry.keyHeader]: key }),
        },
      }),
    catch: () =>
      new KeyedProviderUnavailable({
        status: null,
        message: `${entry.label} did not answer`,
      }),
  })
  if (response.status === 401 || response.status === 403)
    return yield* new KeyRefused({
      message: `${entry.label} refused the key`,
    })
  if (response.status !== 200)
    return yield* new KeyedProviderUnavailable({
      status: response.status,
      message: `${entry.label} answered ${response.status}`,
    })
  return yield* Effect.tryPromise({
    try: (): Promise<unknown> => response.json(),
    catch: () =>
      new KeyedProviderUnavailable({
        status: response.status,
        message: `${entry.label} sent a reply that is not JSON`,
      }),
  })
})

const unreadable = (provider: KeyedProviderId, what: string) =>
  new KeyedProviderUnavailable({
    status: 200,
    message: `${KEYED_PROVIDERS[provider].label} sent ${what} this cannot read`,
  })

/**
 * The account a key belongs to: the provider's own answer, or the member's
 * sign-in address once the probe proves the key.
 */
const keyOwner = Effect.fn('keyed.owner')(function* (
  provider: KeyedProviderId,
  userId: string,
  key: string,
  options: KeyedOptions,
) {
  const check: { readonly owner: string } | { readonly probe: string } =
    KEYED_PROVIDERS[provider].check
  if ('probe' in check) {
    yield* read(provider, check.probe, key, options)
    const member = yield* Effect.promise(async () =>
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, userId))
      ).at(0),
    )
    if (member === undefined)
      return yield* Effect.die('the member pasting a key has no user row')
    return member.email.toLowerCase()
  }
  const parsed = Schema.decodeUnknownOption(keyedOwner)(
    yield* read(provider, check.owner, key, options),
  )
  if (Option.isNone(parsed)) return yield* unreadable(provider, 'an account')
  return parsed.value.email.toLowerCase()
})

/**
 * The key pasted on You → Meeting notes: one row, or the same row with the
 * new key when the member pastes again for the same account.
 */
export const connectKeyProgram = Effect.fn('connectKey')(function* (
  input: {
    readonly userId: string
    readonly provider: KeyedProviderId
    readonly key: string
  },
  options: KeyedOptions = {},
): Effect.fn.Return<
  { readonly connectionId: string; readonly email: string },
  KeyRefused | KeyedProviderUnavailable
> {
  const key = input.key.trim()
  if (key.length === 0 || key.length > 512 || /\s/.test(key))
    return yield* new KeyRefused({ message: 'That is not a key' })
  const email = yield* keyOwner(input.provider, input.userId, key, options)
  const entry = KEYED_PROVIDERS[input.provider]
  const tokensEnc = encryptBundle(
    { type: 'api_key', key },
    { userId: input.userId, provider: input.provider },
  )
  const row = yield* Effect.promise(() =>
    db
      .insert(accountConnection)
      .values({
        userId: input.userId,
        provider: input.provider,
        product: entry.product,
        externalEmail: email,
        tokensEnc,
        scopes: [],
        expiresAt: null,
      })
      .onConflictDoUpdate({
        target: [
          accountConnection.userId,
          accountConnection.provider,
          accountConnection.product,
          accountConnection.externalEmail,
        ],
        set: { tokensEnc, status: 'active', errorReason: null },
      })
      .returning({ id: accountConnection.id }),
  )
  const id = row.at(0)?.id
  if (id === undefined) return yield* Effect.die('the key row was not written')
  return { connectionId: id, email }
})

/** One of the member's keyed rows, never another's. */
const ownKeyed = Effect.fn('keyed.own')(function* (
  userId: string,
  connectionId: string,
) {
  const row = yield* Effect.promise(async () =>
    (
      await db
        .select({
          id: accountConnection.id,
          provider: accountConnection.provider,
          externalEmail: accountConnection.externalEmail,
          status: accountConnection.status,
          errorReason: accountConnection.errorReason,
          lastSyncAt: accountConnection.lastSyncAt,
          settings: accountConnection.settings,
          createdAt: accountConnection.createdAt,
        })
        .from(accountConnection)
        .where(
          and(
            eq(accountConnection.id, connectionId),
            eq(accountConnection.userId, userId),
            inArray(accountConnection.provider, [...KEYED_PROVIDER_IDS]),
          ),
        )
    ).at(0),
  )
  const provider = KEYED_PROVIDER_IDS.find((p) => p === row?.provider)
  if (row === undefined || provider === undefined)
    return yield* new KeyedConnectionNotFound({
      message: 'Not your connection',
    })
  return { ...row, provider }
})

export type RecorderFolder = {
  readonly id: string
  readonly name: string
  readonly ticked: boolean
}

export type RecorderAccount = {
  readonly connectionId: string
  readonly provider: KeyedProviderId
  readonly email: string
  readonly status: 'active' | 'error' | 'revoked'
  readonly errorReason: string | null
  readonly lastSyncAt: Date | null
  readonly settings: RecorderSettings
  /**
   * The member's folders, ticked as `settings` says; empty for a provider
   * with none, null when they could not be listed.
   */
  readonly folders: ReadonlyArray<RecorderFolder> | null
  /** Why the folders are not listed; null when they are. */
  readonly foldersError: string | null
}

/** The member's keyed connections, oldest first, without their folders. */
export async function listKeyedConnections(userId: string) {
  return db
    .select({
      id: accountConnection.id,
      provider: accountConnection.provider,
      email: accountConnection.externalEmail,
      status: accountConnection.status,
    })
    .from(accountConnection)
    .where(
      and(
        eq(accountConnection.userId, userId),
        inArray(accountConnection.provider, [...KEYED_PROVIDER_IDS]),
      ),
    )
    .orderBy(asc(accountConnection.createdAt))
}

/** One keyed connection with its folders listed from the provider, under the member's key. */
export const recorderAccountProgram = Effect.fn('recorderAccount')(function* (
  userId: string,
  connectionId: string,
  options: KeyedOptions = {},
): Effect.fn.Return<RecorderAccount, KeyedConnectionNotFound> {
  const row = yield* ownKeyed(userId, connectionId)
  const settings = readRecorderSettings(row.settings)
  const base = {
    connectionId: row.id,
    provider: row.provider,
    email: row.externalEmail,
    status: row.status,
    errorReason: row.errorReason,
    lastSyncAt: row.lastSyncAt,
    settings,
  }
  const foldersPath = KEYED_PROVIDERS[row.provider].folders
  // No folders to list: nothing to ask the provider.
  if (foldersPath === null) return { ...base, folders: [], foldersError: null }
  const listed = yield* accessTokenFor(connectionId).pipe(
    Effect.mapError((e) => new KeyRefused({ message: e.message })),
    Effect.flatMap((key) =>
      read(row.provider, foldersPath, Redacted.value(key), options),
    ),
    Effect.flatMap((json) => {
      const parsed = Schema.decodeUnknownOption(keyedFolders)(json)
      return Option.isSome(parsed)
        ? Effect.succeed(parsed.value.folders)
        : Effect.fail(unreadable(row.provider, 'folders'))
    }),
    Effect.result,
  )
  if (listed._tag === 'Failure')
    return { ...base, folders: null, foldersError: listed.failure.message }
  const ticked = new Set(settings.folderIds)
  return {
    ...base,
    folders: listed.success.map((f) => ({
      id: f.id,
      name: f.name,
      ticked: ticked.has(f.id),
    })),
    foldersError: null,
  }
})

/**
 * The member's ticks and opt-ins, applied at once. The next run fetches
 * from the ticked folders only and removes what an unticked one held.
 */
export const saveRecorderSettingsProgram = Effect.fn('saveRecorderSettings')(
  function* (
    userId: string,
    connectionId: string,
    settings: RecorderSettings,
  ): Effect.fn.Return<RecorderSettings, KeyedConnectionNotFound> {
    yield* ownKeyed(userId, connectionId)
    const stored = recorderSettingsJson(settings)
    yield* Effect.promise(() =>
      db
        .update(accountConnection)
        .set({ settings: stored })
        .where(eq(accountConnection.id, connectionId)),
    )
    return readRecorderSettings(stored)
  },
)

/** Disconnect: every recorded note the connection's runs wrote, then the row. */
export const disconnectKeyedProgram = Effect.fn('disconnectKeyed')(function* (
  userId: string,
  connectionId: string,
): Effect.fn.Return<{ readonly removed: number }, KeyedConnectionNotFound> {
  yield* ownKeyed(userId, connectionId)
  const removed = yield* Effect.promise(() =>
    removeConnectionRecordings(connectionId),
  )
  const forgotten = yield* Effect.promise(() =>
    forgetConnection(userId, connectionId),
  )
  if (!forgotten)
    return yield* new KeyedConnectionNotFound({
      message: 'Not your connection',
    })
  return { removed }
})
