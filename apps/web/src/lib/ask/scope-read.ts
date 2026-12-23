import { Effect } from 'effect'
import { and, eq, isNull, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { entity, note, objectDef, space, view } from '@spaces/db/schema'
import { resolveEntityRefProgram } from '@spaces/core/writes/read/record'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { askQuery } from './query'
import { NO_SCOPE, droppedLine } from './scope'
import type { TurnScope } from './scope'
import type { AskScopeChip } from './types'

/**
 * A turn's chips read into its narrowing, each chip on its own: one that
 * does not resolve is dropped with a line naming it, and the rest still
 * narrow.
 * - A space chip must name a space that still exists.
 * - A view chip must name a view over an object that the asker may read.
 * - A note chip must name a note the asker may open, by the note page's own
 *   rule. One they may not is dropped as "no longer there", the line a
 *   deleted note prints, so the chip never confirms a private note exists.
 */

export type ResolvedScope = {
  narrowing: TurnScope
  /** The chips the turn is asked in: every chip that resolved. */
  kept: ReadonlyArray<AskScopeChip>
  /** Chips that did not, each with the line the thread prints. */
  dropped: ReadonlyArray<{ chip: AskScopeChip; line: string }>
}

const spaceRow = (id: string) =>
  askQuery(() =>
    db
      .select({ id: space.entityId })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(and(eq(space.entityId, id), isNull(entity.mergedIntoId))),
  ).pipe(Effect.map((rows) => rows.at(0) ?? null))

const viewRow = (id: string, userId: string) =>
  askQuery(() =>
    db
      .select({
        name: view.name,
        filter: view.filter,
        slug: objectDef.slug,
        singular: objectDef.singular,
        plural: objectDef.plural,
      })
      .from(view)
      .innerJoin(objectDef, eq(objectDef.id, view.objectId))
      .where(
        and(
          eq(view.id, id),
          or(eq(view.visibility, 'shared'), eq(view.createdBy, userId)),
        ),
      ),
  ).pipe(Effect.map((rows) => rows.at(0) ?? null))

/** The note, aliased `e` because `canReadNoteSql` reads `e`. */
const noteEntity = alias(entity, 'e')

const readableNote = (id: string, userId: string) =>
  askQuery(() =>
    db
      .select({ id: noteEntity.id })
      .from(noteEntity)
      .innerJoin(note, eq(note.entityId, noteEntity.id))
      .where(and(eq(noteEntity.id, id), canReadNoteSql(userId))),
  ).pipe(Effect.map((rows) => rows.at(0) ?? null))

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const kindOf = (id: string) =>
  askQuery(() =>
    db.select({ kind: entity.kind }).from(entity).where(eq(entity.id, id)),
  ).pipe(Effect.map((rows) => rows.at(0)?.kind ?? null))

/**
 * A `get_context` input asked from the turn's space: `space` set to it,
 * unless the call names a space of its own or its subject is itself a
 * space, which reads its own path. `from` names the space added, null when
 * the input went through as it came. A subject that does not resolve goes
 * through untouched, for the tool to refuse.
 */
export const scopeContextProgram = Effect.fn('ask.scopeContext')(function* (
  userId: string,
  raw: unknown,
  asked: { id: string; name: string } | null,
): Effect.fn.Return<{ input: unknown; from: string | null }> {
  const same = { input: raw, from: null }
  if (
    asked === null ||
    !isRecord(raw) ||
    raw.space !== undefined ||
    typeof raw.entity !== 'string'
  )
    return same
  const subject = yield* Effect.result(
    resolveEntityRefProgram({ id: userId }, raw.entity).pipe(
      Effect.flatMap(kindOf),
    ),
  )
  if (
    subject._tag === 'Failure' ||
    subject.success === null ||
    subject.success === 'space'
  )
    return same
  return { input: { ...raw, space: asked.id }, from: asked.name }
})

export const resolveScopeProgram = Effect.fn('ask.resolveScope')(function* (
  userId: string,
  scope: ReadonlyArray<AskScopeChip>,
): Effect.fn.Return<ResolvedScope> {
  let narrowing: TurnScope = NO_SCOPE
  const kept: Array<AskScopeChip> = []
  const dropped: Array<{ chip: AskScopeChip; line: string }> = []
  for (const chip of scope) {
    if (chip.kind === 'note' && chip.id !== null) {
      const read = yield* Effect.result(readableNote(chip.id, userId))
      if (read._tag === 'Failure')
        dropped.push({ chip, line: droppedLine(chip, 'unread') })
      else if (read.success === null)
        dropped.push({ chip, line: droppedLine(chip, 'gone') })
      else kept.push(chip)
      continue
    }
    if (chip.id === null || (chip.kind !== 'space' && chip.kind !== 'view')) {
      kept.push(chip)
      continue
    }
    const read =
      chip.kind === 'space'
        ? yield* Effect.result(spaceRow(chip.id))
        : yield* Effect.result(viewRow(chip.id, userId))
    if (read._tag === 'Failure') {
      dropped.push({ chip, line: droppedLine(chip, 'unread') })
      continue
    }
    const row = read.success
    if (row === null) {
      dropped.push({ chip, line: droppedLine(chip, 'gone') })
      continue
    }
    kept.push(chip)
    if ('filter' in row) {
      if (narrowing.view === null)
        narrowing = {
          ...narrowing,
          view: {
            name: row.name,
            object: {
              slug: row.slug,
              singular: row.singular,
              plural: row.plural,
            },
            conditions: row.filter,
          },
        }
    } else if (narrowing.space === null)
      narrowing = { ...narrowing, space: { id: row.id, name: chip.name } }
  }
  return { narrowing, kept, dropped }
})
