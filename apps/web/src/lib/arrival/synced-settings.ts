import { Option, Schema } from 'effect'
import type { ConnectionSettings, IntegrationConfig } from '@spaces/db/schema'
import { DEFAULT_MAIL_EXCLUDE } from './noise'
import type { MailExclude } from './noise'

/**
 * A connected mailbox's settings — the keys the Gmail plugin's manifest
 * declares, with the same defaults. Each mailbox keeps its own on its
 * connection (`mailboxSettingsOf`).
 * - `shareBodies` defaults off: synced bodies private to the
 *   mailbox owner. Subject, participants and date are always visible.
 * - A key that is absent or unreadable reads as its default, never as
 *   "share": a config this cannot parse must not widen who reads mail.
 */
export type SyncedMailSettings = {
  shareBodies: boolean
  exclude: MailExclude
}

const readShare = Schema.decodeUnknownOption(Schema.Boolean)
const readStrings = Schema.decodeUnknownOption(Schema.Array(Schema.String))

export function syncedMailSettingsOf(
  config: IntegrationConfig,
): SyncedMailSettings {
  return {
    shareBodies: Option.getOrElse(readShare(config.shareBodies), () => false),
    exclude: {
      senders: Option.getOrElse(
        readStrings(config.excludeSenders),
        () => DEFAULT_MAIL_EXCLUDE.senders,
      ),
      labels: Option.getOrElse(
        readStrings(config.excludeLabels),
        () => DEFAULT_MAIL_EXCLUDE.labels,
      ),
    },
  }
}

/** The config keys, as the plugin's manifest names them. */
export function syncedMailConfig(
  settings: SyncedMailSettings,
): IntegrationConfig {
  return {
    shareBodies: settings.shareBodies,
    excludeSenders: [...settings.exclude.senders],
    excludeLabels: [...settings.exclude.labels],
  }
}

/**
 * One Gmail connection's settings: the keys it holds itself, over what the
 * plugin's row kept when it synced one mailbox only — read for the
 * connection the row binds, so that mailbox keeps its choices.
 */
export function mailboxSettingsOf(
  connection: {
    readonly id: string
    readonly settings: ConnectionSettings | null
  },
  row: {
    readonly connectionId: string | null
    readonly config: IntegrationConfig
  } | null,
): SyncedMailSettings {
  const kept =
    row !== null && row.connectionId === connection.id ? row.config : {}
  return syncedMailSettingsOf({ ...kept, ...(connection.settings ?? {}) })
}
