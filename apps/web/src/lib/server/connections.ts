import { createServerFn } from '@tanstack/react-start'
import {
  connectionIdInput,
  mailboxSyncInput,
  providerAppInput,
  providerChoiceInput,
  providerIdInput,
  providerSetupSettingsInput,
  recorderKeyInput,
  recorderSettingsInput,
} from '../connections/input'
import { input } from './input'

export type {
  AccountsView,
  ConnectionDisconnectResult,
  ConnectionIdInput,
  ConnectionListRow,
  ConnectionsListRow,
  ConsentType,
  GoogleAudience,
  ProviderChoices,
  ProviderMember,
  ProviderPageView,
  ProviderSetupSettingsInput,
  ProviderSetupStepView,
  ProviderSetupValue,
  ProviderUse,
  MailboxSyncInput,
  MailboxSyncResult,
  MailboxSyncView,
  ProviderAppInput,
  ProviderAppRow,
  MeetingNotesView,
  RecorderAccountView,
  RecorderKeyInput,
  RecorderOffer,
  RecorderSettingsInput,
} from '../connections/input'

/**
 * Settings → Connections: each provider's OAuth app — written by an admin,
 * read by any member with the secret redacted — its Set up answers and its
 * uses; and the reader's own accounts under You.
 * Bodies are imported inside the handler so the vault never reaches the
 * client bundle.
 */

/** Every provider as Settings → Connections lists it. */
export const getConnections = createServerFn().handler(async () => {
  const { connectionsListHandler } = await import('../connections/providers')
  return connectionsListHandler()
})

/** One provider's page: its client, Set up answers, uses and who is connected. */
export const getProviderPage = createServerFn()
  .validator(input(providerIdInput))
  .handler(async ({ data }) => {
    const { providerPageHandler } = await import('../connections/providers')
    return providerPageHandler(data)
  })

/** One Set up answer (Workspace or personal Gmail; the consent type), applied at once. */
export const setProviderChoice = createServerFn({ method: 'POST' })
  .validator(input(providerChoiceInput))
  .handler(async ({ data }) => {
    const { setProviderChoiceHandler } =
      await import('../connections/providers')
    return setProviderChoiceHandler(data)
  })

/** Saves a provider's client id and, when given, its secret; returns the redacted row. */
export const setProviderApp = createServerFn({ method: 'POST' })
  .validator(input(providerAppInput))
  .handler(async ({ data }) => {
    const { setProviderAppHandler } =
      await import('../connections/provider-apps')
    return setProviderAppHandler(data)
  })

/**
 * Saves a Set up step's settings (the Drive picker's key and app id) onto
 * its bundled plugin's row; returns each refused field's message instead.
 */
export const setProviderSetupSettings = createServerFn({ method: 'POST' })
  .validator(input(providerSetupSettingsInput))
  .handler(async ({ data }) => {
    const { setProviderSetupSettingsHandler } =
      await import('../connections/providers')
    return setProviderSetupSettingsHandler(data)
  })

/**
 * The accounts pages under You: the session user's own connections (never
 * another member's, no tokens), the providers with a client, and which
 * plugins are installed or offered.
 */
export const getMyAccounts = createServerFn().handler(async () => {
  const { listAccountsHandler } = await import('../connections/list')
  return listAccountsHandler()
})

/** Disconnect one product: deletes the row; revokes when it was the account's last product. */
export const disconnectConnection = createServerFn({ method: 'POST' })
  .validator(input(connectionIdInput))
  .handler(async ({ data }) => {
    const { disconnectConnectionHandler } =
      await import('../connections/custody')
    return disconnectConnectionHandler(data)
  })

/**
 * A synced mailbox's settings on its account page — whether its bodies are
 * shared and its exclude list. The connection's owner only; null when
 * no mail sync is bound to it.
 */
export const getMailboxSync = createServerFn()
  .validator(input(connectionIdInput))
  .handler(async ({ data }) => {
    const { mailboxSyncHandler } = await import('../arrival/mailbox-sync')
    return mailboxSyncHandler(data)
  })

/** Saves them; mail the list now names is taken out, and bodies follow the toggle. */
export const saveMailboxSync = createServerFn({ method: 'POST' })
  .validator(input(mailboxSyncInput))
  .handler(async ({ data }) => {
    const { saveMailboxSyncHandler } = await import('../arrival/mailbox-sync')
    return saveMailboxSyncHandler(data)
  })

/** You → Meeting notes: the reader's recorder keys with their folders, and what they can add. */
export const getMeetingNotes = createServerFn().handler(async () => {
  const { meetingNotesHandler } = await import('../connections/recorders')
  return meetingNotesHandler()
})

/** A key the reader pasted: checked with the provider, then one connection row. */
export const connectRecorderKey = createServerFn({ method: 'POST' })
  .validator(input(recorderKeyInput))
  .handler(async ({ data }) => {
    const { connectRecorderKeyHandler } =
      await import('../connections/recorders')
    return connectRecorderKeyHandler(data)
  })

/** The reader's folder ticks and private opt-ins, applied at once. */
export const saveRecorderSettings = createServerFn({ method: 'POST' })
  .validator(input(recorderSettingsInput))
  .handler(async ({ data }) => {
    const { saveRecorderSettingsHandler } =
      await import('../connections/recorders')
    return saveRecorderSettingsHandler(data)
  })
