import { Effect, Schema } from 'effect'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import {
  accountConnection,
  document,
  emailGrant,
  integration,
  interaction,
  interactionDocument,
  note,
} from '@spaces/db/schema'
import { deleteEntityProgram } from '@spaces/core/writes/entities/delete'
import { removeInteractions } from '@spaces/core/writes/interactions/remove'
import { reclaimBlobIfOrphaned } from '#/lib/documents/blob-refs'
import { mailExclusion, senderEntry } from './noise'
import { mailboxSettingsOf, syncedMailConfig } from './synced-settings'
import type { SyncedMailSettings } from './synced-settings'
import { effectFn } from '#/lib/server/effect'
import { requireUser } from '#/lib/server/shared'
import type {
  MailboxSyncInput,
  MailboxSyncResult,
  MailboxSyncView,
} from '#/lib/connections/input'
import { PRODUCTS } from '#/lib/connections/products'

/**
 * A synced mailbox's settings on its account page: whether its bodies are
 * shared, and its exclude list. Only the connection's owner reads or
 * saves them — not an admin — because they decide who reads the owner's mail.
 * - The toggle moves the visibility of every body already synced, and of the
 *   attachments the owner still authors; `canRead` enforces it on each read
 *   path, so nothing is copied or redacted.
 * - A save whose list now names mail already synced takes that mail out: its
 *   interactions, edges and body notes. Files that arrived on it stay.
 */

export class MailboxSyncFailed extends Schema.TaggedError<MailboxSyncFailed>()(
  'MailboxSyncFailed',
  { message: Schema.String, cause: Schema.Defect() },
) {}

const failed = (message: string) => (cause: unknown) =>
  new MailboxSyncFailed({ message, cause })

/** The plugin a Gmail connection syncs through. */
export const MAIL_SYNC_PLUGIN = PRODUCTS.google.gmail.plugin

/** The product key a Gmail connection carries. */
const MAIL_PRODUCT = 'gmail'

type Bound = {
  integrationId: string
  /** The row's own binding: the one mailbox it synced before each member's did. */
  boundConnectionId: string | null
  settings: SyncedMailSettings
}

/** The user's own Gmail connection and the live mail syncer it syncs through, or null. */
const boundSyncer = (userId: string, connectionId: string) =>
  Effect.tryPromise({
    try: async (): Promise<Bound | null> => {
      const held = (
        await db
          .select({
            id: accountConnection.id,
            settings: accountConnection.settings,
          })
          .from(accountConnection)
          .where(
            and(
              eq(accountConnection.id, connectionId),
              eq(accountConnection.userId, userId),
              eq(accountConnection.provider, 'google'),
              eq(accountConnection.product, MAIL_PRODUCT),
            ),
          )
      ).at(0)
      if (held === undefined) return null
      const row = (
        await db
          .select({
            id: integration.id,
            config: integration.config,
            connectionId: integration.connectionId,
          })
          .from(integration)
          .where(
            and(
              eq(integration.capabilityId, MAIL_SYNC_PLUGIN),
              isNull(integration.removedAt),
            ),
          )
          .orderBy(asc(integration.createdAt))
      ).at(0)
      return row === undefined
        ? null
        : {
            integrationId: row.id,
            boundConnectionId: row.connectionId,
            settings: mailboxSettingsOf(held, row),
          }
    },
    catch: failed('Could not read the mailbox settings'),
  })

const viewOf = (settings: SyncedMailSettings): MailboxSyncView => ({
  shareBodies: settings.shareBodies,
  excludeSenders: [...settings.exclude.senders],
  excludeLabels: [...settings.exclude.labels],
})

/** The account page's read: null when no mail syncer is bound to this connection. */
export const mailboxSyncProgram = Effect.fn('mailboxSync')(function* (
  userId: string,
  connectionId: string,
): Effect.fn.Return<MailboxSyncView | null, MailboxSyncFailed> {
  const bound = yield* boundSyncer(userId, connectionId)
  return bound === null ? null : viewOf(bound.settings)
})

export const saveMailboxSyncProgram = Effect.fn('saveMailboxSync')(function* (
  userId: string,
  input: MailboxSyncInput,
): Effect.fn.Return<MailboxSyncResult, MailboxSyncFailed> {
  const bound = yield* boundSyncer(userId, input.connectionId)
  if (bound === null)
    return yield* new MailboxSyncFailed({
      message: 'No mail sync is running on this account',
      cause: null,
    })
  const senders: Array<string> = []
  for (const raw of input.excludeSenders) {
    const entry = senderEntry(raw)
    if (entry === null)
      return yield* new MailboxSyncFailed({
        message: `“${raw}” is not a domain, an address or a local part like noreply@`,
        cause: null,
      })
    if (!senders.includes(entry)) senders.push(entry)
  }
  const labels = [...new Set(input.excludeLabels)]
  const settings: SyncedMailSettings = {
    shareBodies: input.shareBodies,
    exclude: { senders, labels },
  }

  const outcome = yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        // The choices are the connection's own: each member's mailbox keeps
        // its settings, and the row's config is read only as the bound
        // mailbox's choices from before.
        const current = (
          await tx
            .select({ settings: accountConnection.settings })
            .from(accountConnection)
            .where(eq(accountConnection.id, input.connectionId))
            .for('update')
        ).at(0)
        await tx
          .update(accountConnection)
          .set({
            settings: { ...current?.settings, ...syncedMailConfig(settings) },
          })
          .where(eq(accountConnection.id, input.connectionId))

        // What this mailbox holds: the emails it brought first, whose body
        // its owner authors, and those another member's mailbox brought
        // first that it holds too (their own grant).
        const ownGrant = sql<boolean>`exists (select 1 from ${emailGrant} where ${emailGrant.interactionId} = ${interaction.id} and ${emailGrant.userId} = ${userId} and ${emailGrant.grantedBy} = ${userId})`
        const otherHolder = sql<boolean>`exists (select 1 from ${emailGrant} where ${emailGrant.interactionId} = ${interaction.id} and ${emailGrant.userId} <> ${userId} and ${emailGrant.grantedBy} = ${emailGrant.userId})`
        const rows = await tx
          .select({
            id: interaction.id,
            noteId: interaction.noteId,
            meta: interaction.meta,
            owned: sql<boolean>`${note.authorId} = ${userId}`,
            carried: ownGrant,
            shared: otherHolder,
          })
          .from(interaction)
          .leftJoin(note, eq(note.entityId, interaction.noteId))
          .where(
            and(
              eq(interaction.sourceRef, bound.integrationId),
              eq(interaction.kind, 'email'),
              sql`(${note.authorId} = ${userId} or ${ownGrant})`,
            ),
          )
        const matches = (row: (typeof rows)[number]) =>
          row.meta?.kind === 'email' &&
          mailExclusion(
            {
              sender: row.meta.from === '' ? null : row.meta.from,
              participants: [...row.meta.to, ...row.meta.cc],
              labels: row.meta.labels ?? [],
            },
            settings.exclude,
          ) !== null
        const held = rows.filter((row) => row.owned)
        // An excluded email another member's mailbox also holds stays for
        // them; one this mailbox holds second loses only its grant.
        const excluded = held.filter((row) => !row.shared && matches(row))
        const dropped = rows.filter(
          (row) => !row.owned && row.carried && matches(row),
        )
        if (dropped.length > 0)
          await tx.delete(emailGrant).where(
            and(
              eq(emailGrant.userId, userId),
              eq(emailGrant.grantedBy, userId),
              inArray(
                emailGrant.interactionId,
                dropped.map((row) => row.id),
              ),
            ),
          )
        const { removed, noteIds } = await removeInteractions(
          tx,
          excluded.map((row) => row.id),
        )
        // Read before the rows go; reclaimed once they have.
        const mimeShas = excluded.flatMap((row) =>
          row.meta?.kind === 'email' && row.meta.mime_blob_sha !== null
            ? [row.meta.mime_blob_sha]
            : [],
        )

        const visibility = settings.shareBodies ? 'shared' : 'private'
        const keptRows = held.filter((row) => !excluded.includes(row))
        const kept = keptRows.flatMap((row) =>
          row.noteId === null ? [] : [row.noteId],
        )
        // An attachment another arrival shared has no author left, so it
        // stays shared.
        if (keptRows.length > 0)
          await tx
            .update(document)
            .set({ visibility })
            .where(
              and(
                eq(document.authorId, userId),
                inArray(
                  document.entityId,
                  tx
                    .select({ id: interactionDocument.documentId })
                    .from(interactionDocument)
                    .where(
                      and(
                        inArray(
                          interactionDocument.interactionId,
                          keptRows.map((row) => row.id),
                        ),
                        eq(interactionDocument.role, 'attachment'),
                      ),
                    ),
                ),
              ),
            )
        const revisited =
          kept.length === 0
            ? []
            : await tx
                .update(note)
                .set({ visibility })
                .where(
                  and(
                    inArray(note.entityId, kept),
                    // Only what moves: the count is what changed.
                    eq(
                      note.visibility,
                      settings.shareBodies ? 'private' : 'shared',
                    ),
                  ),
                )
                .returning({ id: note.entityId })
        return {
          removed: removed + dropped.length,
          noteIds,
          mimeShas,
          revisited: revisited.length,
        }
      }),
    catch: failed('Could not save the mailbox settings'),
  })

  // The body notes go through the registry walk, after the rows that held them.
  for (const noteId of outcome.noteIds)
    yield* deleteEntityProgram(noteId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(`a removed email's body ${noteId} stayed`, cause),
      ),
    )

  // A removed email's raw MIME goes with it, unless another row names it.
  for (const sha of new Set(outcome.mimeShas))
    yield* Effect.tryPromise(() => reclaimBlobIfOrphaned(sha)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(`a removed email's MIME ${sha} stayed`, cause),
      ),
    )

  return {
    view: viewOf(settings),
    revisited: outcome.revisited,
    removed: outcome.removed,
  }
})

/** The server fns' bodies. `requireUser()` first, always. */
export async function mailboxSyncHandler(data: {
  connectionId: string
}): Promise<MailboxSyncView | null> {
  const user = await requireUser()
  return effectFn(mailboxSyncProgram)(user.id, data.connectionId)
}

export async function saveMailboxSyncHandler(
  data: MailboxSyncInput,
): Promise<MailboxSyncResult> {
  const user = await requireUser()
  return effectFn(saveMailboxSyncProgram)(user.id, data)
}
