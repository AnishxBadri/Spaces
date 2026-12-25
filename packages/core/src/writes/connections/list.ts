import { and, asc, countDistinct, eq, ne, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { accountConnection, document, integration } from '@spaces/db/schema'
import { pauseBindingsOf } from '../bindings/health'
import type { ConnectionDb } from './token'

/**
 * A user's own connections: the rows Settings → Connections lists, and the
 * local half of Disconnect.
 * - Never selects `tokens_enc`.
 * - Every read and delete is keyed by the user as well as the id, so
 *   another member's row never comes back and never goes.
 */

export type ConnectionListing = {
  readonly id: string
  readonly provider: string
  readonly product: string
  readonly externalEmail: string
  readonly scopes: ReadonlyArray<string>
  readonly status: 'active' | 'error' | 'revoked'
  readonly errorReason: string | null
  readonly lastSyncAt: Date | null
  readonly refreshTokenExpiresAt: Date | null
  readonly createdAt: Date
}

export async function listConnectionsFor(
  userId: string,
  handle: ConnectionDb = db,
): Promise<ConnectionListing[]> {
  return handle
    .select({
      id: accountConnection.id,
      provider: accountConnection.provider,
      product: accountConnection.product,
      externalEmail: accountConnection.externalEmail,
      scopes: accountConnection.scopes,
      status: accountConnection.status,
      errorReason: accountConnection.errorReason,
      lastSyncAt: accountConnection.lastSyncAt,
      refreshTokenExpiresAt: accountConnection.refreshTokenExpiresAt,
      createdAt: accountConnection.createdAt,
    })
    .from(accountConnection)
    .where(eq(accountConnection.userId, userId))
    .orderBy(
      asc(accountConnection.provider),
      asc(accountConnection.product),
      asc(accountConnection.externalEmail),
    )
}

/**
 * How many members hold a connection under a provider, any product; a
 * revoked grant does not count. Connections prints it on the client.
 */
export async function countMembersConnected(
  provider: string,
  handle: ConnectionDb = db,
): Promise<number> {
  const row = (
    await handle
      .select({ value: countDistinct(accountConnection.userId) })
      .from(accountConnection)
      .where(
        and(
          eq(accountConnection.provider, provider),
          ne(accountConnection.status, 'revoked'),
        ),
      )
  ).at(0)
  return row?.value ?? 0
}

/**
 * Deletes one of the user's connections and lets go of what pointed at it,
 * in one transaction. False when the user holds no such row.
 * - Documents that came through it keep their file; `connection_id` goes
 *   null, so they read as copies with no live source. One whose file was
 *   never kept here (a synced email's attachment) turns
 *   `external_status: gone`: its text stays, its file is out of reach.
 * - An integration bound to it is bound to another member's account of the
 *   same product, when there is one; with none it loses its grant
 *   (`connection_id` null) and answers NotConnected until it is bound again.
 * - A folder binding on it pauses, naming who disconnected, until someone
 *   re-binds it with their own connection; nothing it copied is deleted.
 */
export async function forgetConnection(
  userId: string,
  connectionId: string,
  handle: ConnectionDb = db,
): Promise<boolean> {
  return handle.transaction(async (tx) => {
    const owned = (
      await tx
        .select({
          id: accountConnection.id,
          provider: accountConnection.provider,
          product: accountConnection.product,
        })
        .from(accountConnection)
        .where(
          and(
            eq(accountConnection.id, connectionId),
            eq(accountConnection.userId, userId),
          ),
        )
        .for('update')
    ).at(0)
    if (owned === undefined) return false
    await pauseBindingsOf(tx, connectionId, new Date())
    // A row with no bytes here could only be opened through this
    // connection: its text stays, and it reads as gone.
    await tx
      .update(document)
      .set({
        connectionId: null,
        externalStatus: sql`case when ${document.blobSha} is null then 'gone'::external_status else ${document.externalStatus} end`,
      })
      .where(eq(document.connectionId, connectionId))
    // Another member's account of the same product takes its place, the
    // oldest first, as the next connect would have bound it.
    await tx
      .update(integration)
      .set({
        connectionId: sql`(
          select other.id from ${accountConnection} other
          where other.provider = ${owned.provider}
            and other.product = ${owned.product}
            and other.id <> ${connectionId}
            and other.status <> 'revoked'
          order by other.created_at, other.id
          limit 1
        )`,
      })
      .where(eq(integration.connectionId, connectionId))
    await tx
      .delete(accountConnection)
      .where(eq(accountConnection.id, connectionId))
    return true
  })
}
