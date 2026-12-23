import { Schema } from 'effect'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { db } from '@spaces/db'
import { entity, space, standingLine, term } from '@spaces/db/schema'
import { liveLineForUpdate, liveMemoryMatching, memoryLineById } from './read'

/**
 * The only code that inserts into or updates `standing_line` (a fence test
 * holds it). A line's text is never updated: a change inserts a new line
 * that supersedes the old one and ends the old one in the same transaction;
 * a clear only ends it.
 * - Text is trimmed; unchanged text writes nothing; empty text clears.
 * - The owning space or term row is locked first, so two first writes on one
 *   address queue instead of racing the one-live-line index.
 * - Memory (guidance lines) may hold many live lines at a place; its writes
 *   take an advisory lock on the place instead, and refuse in sentences.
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
  const live = (await liveLineForUpdate(tx, a)).at(0)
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

// ---------- memory ----------

/** The longest sentence memory keeps, counted after trimming. */
export const MEMORY_MAX = 280

/** A sentence memory will not keep; `message` is the sentence a person reads. */
export class MemoryInvalid extends Schema.TaggedError<MemoryInvalid>()(
  'MemoryInvalid',
  { message: Schema.String },
) {}

/**
 * No such memory for this member. Another member's personal line answers
 * this too, an admin's included: for anyone but its owner it does not exist.
 */
export class MemoryNotFound extends Schema.TaggedError<MemoryNotFound>()(
  'MemoryNotFound',
  { message: Schema.String },
) {}

/** Refused for a reason the member can act on: an archived space, an ended line. */
export class MemoryRefused extends Schema.TaggedError<MemoryRefused>()(
  'MemoryRefused',
  { message: Schema.String },
) {}

export type MemoryFailure = MemoryInvalid | MemoryNotFound | MemoryRefused

const notFound = () => new MemoryNotFound({ message: 'Not found' })

/** Where a memory sits: the fund, a space, or the acting member alone. */
export type MemoryPlace =
  { kind: 'fund' } | { kind: 'space'; spaceId: string } | { kind: 'mine' }

/** A guidance line as the memory writer hands it back. */
export type MemoryLine = {
  id: string
  text: string
  spaceId: string | null
  userId: string | null
  createdBy: string | null
  createdAt: Date
  suggestionId: string | null
  supersedesId: string | null
  endedAt: Date | null
}

/** What a memory write did: the live line, and whether this call wrote it. */
export type MemoryWrite = { line: MemoryLine; written: boolean }

/** The trimmed sentence, or the refusal a person reads. */
function sentenceOf(text: string): string {
  const sentence = text.trim()
  if (sentence === '')
    throw new MemoryInvalid({ message: 'Write the sentence to remember.' })
  if (sentence.length > MEMORY_MAX)
    throw new MemoryInvalid({
      message: `Keep it to ${String(MEMORY_MAX)} characters or fewer.`,
    })
  return sentence
}

/**
 * Lock a space for a memory write and refuse it unless it is live: present,
 * not merged away, and neither it nor an ancestor archived.
 */
async function liveSpaceLocked(tx: Tx, spaceId: string): Promise<void> {
  const row = (
    await tx
      .select({
        id: space.entityId,
        archived: sql<boolean>`exists (
          select 1 from space arch
          where arch.path @> ${space.path} and arch.archived_at is not null
        )`,
      })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(eq(space.entityId, spaceId), isNull(entity.mergedIntoId)))
      .for('update', { of: space })
  ).at(0)
  if (!row) throw notFound()
  if (row.archived)
    throw new MemoryRefused({ message: 'That space is archived.' })
}

/**
 * Serialize writes at one place, so two members remembering one sentence
 * at once write one line: memory has no unique index to race on.
 */
async function lockPlace(
  tx: Tx,
  place: { spaceId: string | null; userId: string | null },
): Promise<void> {
  const key = `memory:${place.spaceId ?? ''}:${place.userId ?? ''}`
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
}

/**
 * A guidance line this member may change, forget or share, locked. Anyone's
 * fund or space line; only their own personal line, and for anyone else a
 * personal line is `Not found`. An ended line refuses.
 */
async function ownLineLocked(
  tx: Tx,
  actorId: string,
  lineId: string,
): Promise<MemoryLine> {
  const line = (await memoryLineById(tx, lineId).for('update')).at(0)
  if (!line || (line.userId !== null && line.userId !== actorId))
    throw notFound()
  if (line.endedAt !== null)
    throw new MemoryRefused({
      message: 'That memory was changed or forgotten since.',
    })
  if (line.spaceId !== null) await liveSpaceLocked(tx, line.spaceId)
  return line
}

async function endLine(
  tx: Tx,
  actorId: string,
  lineId: string,
  at: Date,
): Promise<void> {
  await tx
    .update(standingLine)
    .set({ endedAt: at, endedBy: actorId })
    .where(eq(standingLine.id, lineId))
}

async function insertMemory(
  tx: Tx,
  values: {
    spaceId: string | null
    userId: string | null
    text: string
    createdBy: string
    createdAt: Date
    suggestionId: string | null
    supersedesId: string | null
  },
): Promise<MemoryLine> {
  const row = (
    await tx
      .insert(standingLine)
      .values({ kind: 'guidance', ...values })
      .returning({
        id: standingLine.id,
        text: standingLine.text,
        spaceId: standingLine.spaceId,
        userId: standingLine.userId,
        createdBy: standingLine.createdBy,
        createdAt: standingLine.createdAt,
        suggestionId: standingLine.suggestionId,
        supersedesId: standingLine.supersedesId,
        endedAt: standingLine.endedAt,
      })
  ).at(0)
  if (!row) throw new Error('standing_line insert returned no row')
  return row
}

/** The table's address for a place, the member standing in for `mine`. */
const addressOf = (actorId: string, place: MemoryPlace) => ({
  spaceId: place.kind === 'space' ? place.spaceId : null,
  userId: place.kind === 'mine' ? actorId : null,
})

/**
 * Remember one sentence for the fund, a space or the member, in the
 * caller's transaction. A sentence a live line at the same place already
 * says, ignoring case and surrounding space, writes nothing and hands that
 * line back. `suggestionId` is the offer accepted to write it, if one was.
 */
export async function rememberInTx(
  tx: Tx,
  actorId: string,
  place: MemoryPlace,
  text: string,
  suggestionId: string | null = null,
): Promise<MemoryWrite> {
  const sentence = sentenceOf(text)
  if (place.kind === 'space') await liveSpaceLocked(tx, place.spaceId)
  const address = addressOf(actorId, place)
  await lockPlace(tx, address)
  const held = (await liveMemoryMatching(tx, address, sentence)).at(0)
  if (held) return { line: held, written: false }
  const line = await insertMemory(tx, {
    ...address,
    text: sentence,
    createdBy: actorId,
    createdAt: new Date(),
    suggestionId,
    supersedesId: null,
  })
  return { line, written: true }
}

/**
 * Change a live line: a new line at the same place supersedes it and the
 * old one ends, in the caller's transaction, so the old wording stays with
 * its author and day. The same wording writes nothing; a wording another
 * live line there already says ends this one and hands that one back.
 */
export async function changeMemoryInTx(
  tx: Tx,
  actorId: string,
  lineId: string,
  text: string,
  suggestionId: string | null = null,
): Promise<MemoryWrite> {
  const sentence = sentenceOf(text)
  const old = await ownLineLocked(tx, actorId, lineId)
  if (old.text === sentence) return { line: old, written: false }
  const address = { spaceId: old.spaceId, userId: old.userId }
  await lockPlace(tx, address)
  const now = new Date()
  await endLine(tx, actorId, old.id, now)
  const held = (await liveMemoryMatching(tx, address, sentence)).at(0)
  if (held) return { line: held, written: false }
  const line = await insertMemory(tx, {
    ...address,
    text: sentence,
    createdBy: actorId,
    createdAt: now,
    suggestionId,
    supersedesId: old.id,
  })
  return { line, written: true }
}

/** Forget a live line: it ends, by this member, and stays in the history. */
export async function forgetMemoryInTx(
  tx: Tx,
  actorId: string,
  lineId: string,
): Promise<MemoryLine> {
  const line = await ownLineLocked(tx, actorId, lineId)
  const now = new Date()
  await endLine(tx, actorId, line.id, now)
  return { ...line, endedAt: now }
}

/**
 * Share one of the member's own lines with the fund or a space: the shared
 * line is written signed by them and the personal one ends, in the
 * caller's transaction. Anyone else's line, and a line that is not
 * personal, is `Not found`. A sentence the place already holds is not
 * written twice; the personal line still ends.
 */
export async function shareMemoryInTx(
  tx: Tx,
  actorId: string,
  lineId: string,
  to: { kind: 'fund' } | { kind: 'space'; spaceId: string },
): Promise<MemoryWrite> {
  const own = await ownLineLocked(tx, actorId, lineId)
  if (own.userId !== actorId) throw notFound()
  if (to.kind === 'space') await liveSpaceLocked(tx, to.spaceId)
  const address = addressOf(actorId, to)
  await lockPlace(tx, address)
  const now = new Date()
  await endLine(tx, actorId, own.id, now)
  const held = (await liveMemoryMatching(tx, address, own.text)).at(0)
  if (held) return { line: held, written: false }
  const line = await insertMemory(tx, {
    ...address,
    text: own.text,
    createdBy: actorId,
    createdAt: now,
    suggestionId: null,
    supersedesId: null,
  })
  return { line, written: true }
}
