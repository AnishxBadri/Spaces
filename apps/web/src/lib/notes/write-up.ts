import { Effect } from 'effect'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@spaces/db'
import { entity, interaction, suggestion } from '@spaces/db/schema'
import { ref } from '@spaces/core/context/ref'
import { readTaskPayload } from '@spaces/core/ai/task'
import { canReadNoteSql } from '@spaces/core/writes/read/search'
import { meetingEndsAt } from '#/lib/interactions/meeting-read'
import { writeUpRef } from '#/lib/tasks/action-items'
import { noteAttendeesProgram } from './list-record'
import { notesQuery } from './query'

/**
 * A meeting's write-up as its sheet reads it: the meeting it writes up and
 * the action items nobody has made a task of or skipped. Outside the
 * server-fn modules, whose plain exports ship to the browser.
 */

/** One pending action item: the open `task` suggestion `Add task` and `Skip` decide. */
export type PendingActionItem = {
  readonly id: string
  readonly title: string
  /** `YYYY-MM-DD`, or null for a dateless item. */
  readonly due: string | null
}

/** The meeting a write-up writes up, and its pending action items. */
export type NoteWriteUp = {
  readonly meeting: {
    readonly id: string
    readonly kind: 'meeting' | 'call'
    /** ISO instants; a call with no end ends at its start. */
    readonly startsAt: string
    readonly endsAt: string
    /** The people in it by name, the reader left out. */
    readonly people: ReadonlyArray<string>
  }
  readonly items: ReadonlyArray<PendingActionItem>
}

/**
 * Each write-up's pending action items, oldest first: the open `task`
 * suggestions that cite it beside its meeting, the same ones the Tasks
 * page's band, Today and the meeting decide. An archived record's items
 * wait on its page, as on the Tasks band.
 */
export const pendingActionItemsProgram = Effect.fn('notes.pendingActionItems')(
  function* (noteIds: ReadonlyArray<string>) {
    const out = new Map<string, Array<PendingActionItem>>()
    if (noteIds.length === 0) return out
    const open = yield* notesQuery(() =>
      db
        .select({
          id: suggestion.id,
          refs: suggestion.refs,
          payload: suggestion.payload,
        })
        .from(suggestion)
        .where(
          and(
            eq(suggestion.kind, 'task'),
            eq(suggestion.status, 'open'),
            sql`${suggestion.refs} && array[${sql.join(
              noteIds.map((id) => sql`${ref.note(id)}`),
              sql`, `,
            )}]::text[]`,
            sql`not exists (select 1 from entity ae where ae.id = ${suggestion.entityId} and ae.archived_at is not null)`,
          ),
        )
        .orderBy(asc(suggestion.createdAt), asc(suggestion.id)),
    )
    const wanted = new Set(noteIds)
    for (const s of open) {
      const noteId = writeUpRef(s.refs)
      if (noteId === null || !wanted.has(noteId)) continue
      const payload = readTaskPayload(s.payload)
      if (payload === null) continue
      out.set(noteId, [
        ...(out.get(noteId) ?? []),
        { id: s.id, title: payload.title, due: payload.due },
      ])
    }
    return out
  },
)

/** The note's entity, aliased `e` because `canReadNoteSql` reads `e`. */
const noteEntity = alias(entity, 'e')

/**
 * The write-up's meeting and pending items for `readerId`; null when the
 * note is no meeting's or call's write-up, or not the reader's to read, so
 * nothing of the meeting reaches a reader the note is refused to.
 */
export const noteWriteUpProgram = Effect.fn('notes.writeUp')(function* (
  readerId: string,
  noteId: string,
) {
  const meeting = (yield* notesQuery(() =>
    db
      .select({
        id: interaction.id,
        kind: interaction.kind,
        occurredAt: interaction.occurredAt,
        meta: interaction.meta,
      })
      .from(interaction)
      .innerJoin(noteEntity, eq(noteEntity.id, interaction.noteId))
      .where(
        and(
          eq(interaction.noteId, noteId),
          inArray(interaction.kind, ['meeting', 'call']),
          canReadNoteSql(readerId),
        ),
      )
      .orderBy(asc(interaction.occurredAt), asc(interaction.id))
      .limit(1),
  )).at(0)
  if (meeting === undefined) return null
  const kind = meeting.kind === 'call' ? 'call' : 'meeting'
  const [people, items] = yield* Effect.all([
    noteAttendeesProgram(readerId, noteId),
    pendingActionItemsProgram([noteId]),
  ])
  return {
    meeting: {
      id: meeting.id,
      kind,
      startsAt: meeting.occurredAt.toISOString(),
      endsAt: meetingEndsAt(meeting.occurredAt, meeting.meta),
      people,
    },
    items: items.get(noteId) ?? [],
  } satisfies NoteWriteUp
})
