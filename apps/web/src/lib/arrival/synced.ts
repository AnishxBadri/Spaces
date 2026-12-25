import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { accountConnection, integration } from '@spaces/db/schema'
import type { EmailResult } from '@spaces/sdk'
import type {
  EmailInput,
  EmailLaneContext,
} from '@spaces/core/writes/interactions/email-lane'
import { fileArrivalProgram } from './file'
import { arrivalFromSource } from './message'
import { internalMailRefusal, mailExclusion } from './noise'
import { workspaceIdentity } from './participant-records'
import { decideParticipants } from './participants'
import { mailboxSettingsOf } from './synced-settings'
import type { SyncedMailSettings } from './synced-settings'

/**
 * The synced mailbox's arrival lane: what `Content.logEmail` files through,
 * on the forwarding mailbox's parser, noise rules, participants module and
 * writer, so a thread both forwarded and synced is one interaction.
 * - The run's connection decides — the member's mailbox it syncs: its owner
 *   authors the body, its address is never a participant, and its own
 *   settings say who reads the body.
 * - Refused before anything is stored: mail received before the connection
 *   (forward-only), noise, whatever the exclude list names, and a message
 *   with nobody outside the workspace on it. Mail already held stays.
 */

export class SyncedMailFailed extends Schema.TaggedError<SyncedMailFailed>()(
  'SyncedMailFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.saveMail
}

export type SyncedMailbox = {
  integrationId: string
  /** The connection its attachments' files are fetched back through. */
  connectionId: string
  ownerId: string
  address: string
  connectedAt: Date
  settings: SyncedMailSettings
}

/**
 * The mailbox a run syncs: the member's connection it names, else the one
 * the row binds; null when there is neither.
 */
export const syncedMailboxProgram = Effect.fn('syncedMailbox')(function* (
  integrationId: string,
  connectionId: string | null = null,
): Effect.fn.Return<SyncedMailbox | null, SyncedMailFailed> {
  const row = yield* Effect.tryPromise({
    try: async () => {
      const bound = (
        await db
          .select({
            config: integration.config,
            connectionId: integration.connectionId,
          })
          .from(integration)
          .where(eq(integration.id, integrationId))
      ).at(0)
      const id = connectionId ?? bound?.connectionId ?? null
      if (bound === undefined || id === null) return undefined
      const held = (
        await db
          .select({
            id: accountConnection.id,
            ownerId: accountConnection.userId,
            address: accountConnection.externalEmail,
            connectedAt: accountConnection.createdAt,
            settings: accountConnection.settings,
          })
          .from(accountConnection)
          .where(eq(accountConnection.id, id))
      ).at(0)
      return held === undefined ? undefined : { bound, held }
    },
    catch: (cause) => new SyncedMailFailed({ cause }),
  })
  if (row === undefined) return null
  return {
    integrationId,
    connectionId: row.held.id,
    ownerId: row.held.ownerId,
    address: row.held.address,
    connectedAt: row.held.connectedAt,
    settings: mailboxSettingsOf(row.held, row.bound),
  }
})

const refused = (reason: string): EmailResult => ({
  outcome: 'refused',
  reason,
})

/** The header the Gmail plugin repeats the host's Message-ID under. */
const SPACES_ID =
  /^x-spaces-message-id:[ \t]*<?(spaces-[^<>\s@]+@[^<>\s@]+)>?[ \t]*$/im

/**
 * The Message-ID this workspace minted for a message it sent through the
 * mailbox, read from the copy's headers; null on any other mail.
 * - Gmail replaces `Message-ID` with its own and keeps this header, so the
 *   minted id is the only thing the send can find its outgoing row by.
 * - Only the mailbox's own mail is believed: anyone can write a header.
 */
export function mintedIdOf(
  raw: Uint8Array | string,
  from: string | null,
  mailbox: string,
): string | null {
  if (from === null || from.toLowerCase() !== mailbox.toLowerCase()) return null
  const text = Buffer.from(raw).toString('latin1')
  const end = text.search(/\r?\n\r?\n/)
  // A long header may arrive folded onto a second line.
  const head = (end === -1 ? text : text.slice(0, end)).replace(
    /\r?\n[ \t]+/g,
    ' ',
  )
  return SPACES_ID.exec(head)?.at(1) ?? null
}

export const logSyncedEmailProgram = Effect.fn('logSyncedEmail')(function* (
  ctx: EmailLaneContext,
  input: EmailInput,
): Effect.fn.Return<EmailResult, SyncedMailFailed> {
  const box = yield* syncedMailboxProgram(
    ctx.integrationId,
    ctx.connectionId ?? null,
  )
  if (box === null) return refused('no mailbox connection is bound')
  if (input.receivedAt.getTime() < box.connectedAt.getTime())
    return refused('received before the mailbox was connected')

  // Bytes the parser cannot read never will: a refusal, not a retry.
  const arrival = yield* Effect.tryPromise({
    try: () =>
      arrivalFromSource(Buffer.from(input.raw), {
        mailboxAddress: box.address,
        receivedAt: input.receivedAt,
      }),
    catch: (cause) => new SyncedMailFailed({ cause }),
  }).pipe(Effect.catch(() => Effect.succeed(null)))
  if (arrival === null) return refused('unparseable: the message is not MIME')
  if (arrival.kind === 'refused')
    return refused(`${arrival.refusal.reason}: ${arrival.refusal.detail}`)
  const message = arrival.message

  // A message the member sent from this workspace is filed whatever the
  // lists and the internal rule say: they wrote it here, and its send waits
  // on this row to know the mail went.
  const sentAs = mintedIdOf(input.raw, message.from?.email ?? null, box.address)
  if (sentAs === null) {
    const excluded = mailExclusion(
      {
        sender: message.from?.email ?? null,
        participants: message.participants.map((p) => p.email),
        labels: input.labels,
      },
      box.settings.exclude,
    )
    if (excluded !== null)
      return refused(`${excluded.reason}: ${excluded.detail}`)

    // Who "we" are is the participants module's, read now; the mailbox's own
    // address is ours even when it is not the owner's sign-in address.
    const identity = yield* Effect.tryPromise({
      try: () => workspaceIdentity(box.integrationId),
      catch: (cause) => new SyncedMailFailed({ cause }),
    })
    const internal = internalMailRefusal({
      forwarded: message.forwarded,
      decisions: decideParticipants({
        from: message.from,
        to: message.to,
        cc: message.cc,
        ownDomains: identity.ownDomains,
        memberEmails: [...identity.memberEmails, box.address],
      }),
    })
    if (internal !== null)
      return refused(`${internal.reason}: ${internal.detail}`)
  }

  const filed = yield* fileArrivalProgram(
    message,
    { integrationId: box.integrationId, authorId: box.ownerId },
    {
      visibility: box.settings.shareBodies ? 'shared' : 'private',
      labels: input.labels,
      mailboxOwner: box.ownerId,
      mailbox: {
        connectionId: box.connectionId,
        providerMessageId: input.providerMessageId,
      },
      ...(input.snippet === undefined ? {} : { snippet: input.snippet }),
      ...(sentAs === null ? {} : { sentAs }),
    },
  ).pipe(Effect.mapError((e) => new SyncedMailFailed({ cause: e.cause })))
  return filed.kind === 'duplicate'
    ? { outcome: 'duplicate' }
    : { outcome: 'created', interactionId: filed.interactionId }
})
