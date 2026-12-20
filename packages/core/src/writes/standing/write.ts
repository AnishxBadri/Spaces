import { and, eq, isNull } from 'drizzle-orm'
import type { db } from '@spaces/db'
import { space, standingLine, term } from '@spaces/db/schema'

/**
 * The only code that inserts into or updates `standing_line` (a fence test
 * holds it). A line's text is never updated: a change inserts a new line
 * that supersedes the old one and ends the old one in the same transaction;
 * a clear only ends it.
 * - Text is trimmed; unchanged text writes nothing; empty text clears.
 * - The owning space or term row is locked first, so two first writes on one
 *   address queue instead of racing the one-live-line index.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** What a set did: the live text before and after, and whether it wrote. */
export type LineChange = {
  from: string | null
  to: string | null
  changed: boolean
}

type Address =
  { kind: 'criteria'; spaceId: string } | { kind: 'definition'; termId: string }

const addressed = (a: Address) =>
  a.kind === 'criteria'
    ? eq(standingLine.spaceId, a.spaceId)
    : eq(standingLine.termId, a.termId)

async function lockOwner(tx: Tx, a: Address): Promise<boolean> {
  const rows =
    a.kind === 'criteria'
      ? await tx
          .select({ id: space.entityId })
          .from(space)
          .where(eq(space.entityId, a.spaceId))
          .for('update')
      : await tx
          .select({ id: term.entityId })
          .from(term)
          .where(eq(term.entityId, a.termId))
          .for('update')
  return rows.length > 0
}

async function setLine(
  tx: Tx,
  actorId: string | null,
  a: Address,
  text: string,
): Promise<LineChange | null> {
  if (!(await lockOwner(tx, a))) return null
  const next = text.trim() === '' ? null : text.trim()
  const live = (
    await tx
      .select({ id: standingLine.id, text: standingLine.text })
      .from(standingLine)
      .where(
        and(
          eq(standingLine.kind, a.kind),
          addressed(a),
          isNull(standingLine.endedAt),
        ),
      )
      .for('update')
  ).at(0)
  const from = live?.text ?? null
  if (from === next) return { from, to: next, changed: false }

  const now = new Date()
  if (live) {
    await tx
      .update(standingLine)
      .set({ endedAt: now, endedBy: actorId })
      .where(eq(standingLine.id, live.id))
  }
  if (next !== null) {
    await tx.insert(standingLine).values({
      kind: a.kind,
      ...(a.kind === 'criteria'
        ? { spaceId: a.spaceId }
        : { termId: a.termId }),
      text: next,
      createdBy: actorId,
      createdAt: now,
      supersedesId: live?.id ?? null,
    })
  }
  return { from, to: next, changed: true }
}

/**
 * Set, change or clear a space's criteria. Null when there is no such space.
 * `actorId` is null only for a line no person wrote.
 */
export const setSpaceCriteriaLine = (
  tx: Tx,
  actorId: string | null,
  spaceId: string,
  text: string,
): Promise<LineChange | null> =>
  setLine(tx, actorId, { kind: 'criteria', spaceId }, text)

/**
 * Set, change or clear a term's definition. Null when there is no such term.
 * `actorId` is null only for a line no person wrote.
 */
export const setTermDefinitionLine = (
  tx: Tx,
  actorId: string | null,
  termId: string,
  text: string,
): Promise<LineChange | null> =>
  setLine(tx, actorId, { kind: 'definition', termId }, text)
