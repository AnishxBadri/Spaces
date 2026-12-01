import { Effect } from 'effect'
import { and, asc, eq, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { suggestion } from '@spaces/db/schema'
import { parseRef } from '@spaces/core/context/ref'
import { readTaskPayload } from '@spaces/core/ai/task'
import { TaskQueryFailed, readableWriteUpsProgram } from './list'
import type { TaskWriteUp } from './write-up'

/**
 * The `Action items` band over Tasks › Open: every write-up's pending
 * action items, the same open `task` suggestions Today and the meeting
 * decide, so a decision on one surface is a decision on all three. An item
 * is not a task yet: it never reaches the task rows, `Open n`, the ruler
 * or the sidebar's count. `listActionItems` is the request half only.
 */

/** One pending action item, as the band's row reads it. */
export type ActionItem = {
  /** The suggestion's id: what `Add task` and `Skip` decide. */
  readonly id: string
  readonly title: string
  /** `YYYY-MM-DD`, or null for a dateless item. */
  readonly due: string | null
  readonly writeUp: TaskWriteUp
  /** When it was proposed, ISO. */
  readonly at: string
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TaskQueryFailed({ cause }),
  })

/** The write-up an item was read from: the note it cites beside its meeting. */
export function writeUpRef(refs: ReadonlyArray<string>): string | null {
  const parsed = refs.map(parseRef)
  if (!parsed.some((r) => r?.kind === 'interaction')) return null
  for (const r of parsed) if (r?.kind === 'note') return r.entityId
  return null
}

/**
 * The pending items for `assignee`'s tasks (`Mine`: the author of the
 * write-up, whose task an accepted item becomes), or everyone's, oldest
 * first. Only an item whose write-up the reader may read is listed, as the
 * meeting shows only a readable write-up's items.
 */
export const actionItemsProgram = Effect.fn('actionItemsProgram')(function* (
  readerId: string,
  assignee: string | undefined,
): Effect.fn.Return<Array<ActionItem>, TaskQueryFailed> {
  const open = yield* query(() =>
    db
      .select({
        id: suggestion.id,
        payload: suggestion.payload,
        refs: suggestion.refs,
        createdAt: suggestion.createdAt,
      })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'task'),
          eq(suggestion.status, 'open'),
          // As Today's queue: an archived record's items wait on its page.
          sql`not exists (select 1 from entity ae where ae.id = ${suggestion.entityId} and ae.archived_at is not null)`,
          assignee === undefined
            ? undefined
            : sql`${suggestion.payload} ->> 'assignee_id' = ${assignee}`,
        ),
      )
      .orderBy(asc(suggestion.createdAt), asc(suggestion.id)),
  )
  const items = open.flatMap((s) => {
    const payload = readTaskPayload(s.payload)
    const noteId = writeUpRef(s.refs)
    return payload === null || noteId === null ? [] : [{ s, payload, noteId }]
  })
  const readable = yield* readableWriteUpsProgram(
    items.map((i) => i.noteId),
    readerId,
  )
  return items.flatMap(({ s, payload, noteId }) => {
    const writeUp = readable.get(noteId)
    return writeUp === undefined
      ? []
      : [
          {
            id: s.id,
            title: payload.title,
            due: payload.due,
            writeUp,
            at: s.createdAt.toISOString(),
          },
        ]
  })
})
