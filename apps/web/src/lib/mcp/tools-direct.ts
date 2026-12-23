import { Effect } from 'effect'
import { and, eq, or, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { apiToken, entity, note, objectDef } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import {
  McpToolQueryFailed,
  McpToolRefused,
  resolveEntityRefProgram,
} from '@spaces/core/writes/read/record'
import { noteSource } from '@spaces/core/writes/ai/chunk-sources'
import { TASK_RECORD_KINDS } from '#/lib/tasks/kinds'
import { createTaskProgram } from '#/lib/tasks/create'
import type { TaskInsertFailed, TaskRowMissing } from '#/lib/tasks/create'
import { createNoteProgram } from '#/lib/notes/create'
import type { NoteCreateFailed } from '#/lib/notes/create'
import { enqueueSourceEmbedProgram } from '#/lib/ai/enqueue-embed'
import { appOrigin, recordUrl } from './record-url'

/**
 * `create_task` and `write_note`: the two writes an outside assistant makes
 * directly, with no Review step, because a task and a note are cheap,
 * additive and easy to delete.
 * - Each goes through the app's own writer, as the token's owner, with the
 *   token stored on the row and on the History line it leaves on each record
 *   it is about.
 * - A note is born private to the owner and must be filed under a record or
 *   a space; the owner shares it from the note's menu.
 * - Counting, the read-only rule and the call log are the server's, keyed
 *   off the tool's `writes`.
 */

/** A note's body at most this many characters. */
export const NOTE_BODY_MAX = 20_000

/** At most this many records a task is about, as the task window allows. */
export const TASK_ABOUT_MAX = 10

export const NOTE_NEEDS_ABOUT =
  'A note needs a record or a space to be filed under.'

type Caller = { userId: string; tokenId: string }

/** A record a write is about, with its page. */
export type WrittenAbout = {
  id: string
  name: string
  kind: string
  url: string | null
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new McpToolQueryFailed({ cause }),
  })

type AboutRow = {
  id: string
  kind: string
  name: string
  mergedIntoId: string | null
  objectSlug: string | null
}

const loadRecord = (id: string) =>
  query(() =>
    db
      .select({
        id: entity.id,
        kind: entity.kind,
        name: entity.canonicalName,
        mergedIntoId: entity.mergedIntoId,
        objectSlug: objectDef.slug,
      })
      .from(entity)
      .leftJoin(objectDef, eq(objectDef.id, entity.objectId))
      .where(eq(entity.id, id)),
  ).pipe(Effect.map((rows): AboutRow | undefined => rows.at(0)))

const ABOUT_KINDS: ReadonlySet<string> = new Set(TASK_RECORD_KINDS)

/**
 * A record or a space by id or exact name, as a task's `About` takes it:
 * a merged-away one answers its survivor, and a note, a file or a term is
 * no record to be about, refused as one that is not there.
 */
const aboutProgram = Effect.fn('directWriteAbout')(function* (
  ownerId: string,
  ref: string,
): Effect.fn.Return<
  AboutRow & { url: string | null },
  McpToolRefused | McpToolQueryFailed
> {
  const id = yield* resolveEntityRefProgram({ id: ownerId }, ref, {
    kinds: TASK_RECORD_KINDS,
  })
  let row = yield* loadRecord(id)
  if (row?.mergedIntoId) row = yield* loadRecord(row.mergedIntoId)
  if (row === undefined || !ABOUT_KINDS.has(row.kind))
    return yield* new McpToolRefused({ message: `No record ${ref.trim()}` })
  return {
    ...row,
    url: recordUrl(
      { kind: row.kind, id: row.id, objectSlug: row.objectSlug },
      appOrigin(),
    ),
  }
})

/**
 * A member by name or email, case ignored; the token's owner when none is
 * named. A name two members share refuses, listing their emails.
 */
const assigneeProgram = Effect.fn('directWriteAssignee')(function* (
  ownerId: string,
  raw: string | undefined,
): Effect.fn.Return<
  { id: string; name: string },
  McpToolRefused | McpToolQueryFailed
> {
  const wanted = raw?.trim() ?? ''
  if (wanted === '') {
    const owner = (yield* query(() =>
      db
        .select({ id: user.id, name: user.name })
        .from(user)
        .where(eq(user.id, ownerId)),
    )).at(0)
    if (owner === undefined)
      return yield* new McpToolRefused({ message: 'No member owns this token' })
    return owner
  }
  const rows = yield* query(() =>
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(
        and(
          eq(user.banned, false),
          or(
            sql`lower(${user.email}) = lower(${wanted})`,
            sql`lower(${user.name}) = lower(${wanted})`,
          ),
        ),
      ),
  )
  const only = rows.at(0)
  if (only === undefined)
    return yield* new McpToolRefused({
      message: `No member is named or has the email "${wanted}"`,
    })
  if (rows.length > 1)
    return yield* new McpToolRefused({
      message: `${String(rows.length)} members are named "${wanted}" — ask again by email: ${rows
        .map((r) => r.email)
        .join(', ')}`,
    })
  return { id: only.id, name: only.name }
})

// ---------------------------------------------------------------------------
// create_task

export type CreateTaskToolInput = {
  readonly text: string
  readonly due?: string | undefined
  readonly about?: ReadonlyArray<string> | undefined
  readonly assignee?: string | undefined
}

export type CreatedTask = {
  id: string
  text: string
  due: string | null
  assignee: string
  about: Array<WrittenAbout>
  url: string | null
  note: string
}

/** The task window's write, `createTaskProgram`, as the token's owner. */
export const createTaskToolProgram = Effect.fn('createTaskToolProgram')(
  function* (
    caller: Caller,
    input: CreateTaskToolInput,
  ): Effect.fn.Return<
    CreatedTask,
    McpToolRefused | McpToolQueryFailed | TaskInsertFailed | TaskRowMissing
  > {
    const text = input.text.trim()
    const assignee = yield* assigneeProgram(caller.userId, input.assignee)
    const about: Array<AboutRow & { url: string | null }> = []
    for (const ref of input.about ?? []) {
      const found = yield* aboutProgram(caller.userId, ref)
      if (!about.some((a) => a.id === found.id)) about.push(found)
    }
    const { id } = yield* createTaskProgram({
      content: text,
      dueDate: input.due ?? null,
      assigneeId: assignee.id,
      createdBy: caller.userId,
      entityIds: about.map((a) => a.id),
      viaTokenId: caller.tokenId,
    })
    return {
      id,
      text,
      due: input.due ?? null,
      assignee: assignee.name,
      about: about.map(({ id: aboutId, name, kind, url }) => ({
        id: aboutId,
        name,
        kind,
        url,
      })),
      url: recordUrl({ kind: 'task', id }, appOrigin()),
      note: 'Written: the task is in Spaces now, with no Review step.',
    }
  },
)

// ---------------------------------------------------------------------------
// write_note

export type WriteNoteToolInput = {
  readonly title: string
  readonly body: string
  readonly about?: string | undefined
}

export type WrittenNote = {
  id: string
  title: string
  filedUnder: WrittenAbout
  visibleTo: 'only the token’s owner'
  url: string | null
  note: string
}

/**
 * The app's note writer, `createNoteProgram`, as the token's owner: filed
 * under the one record or space, born private, its body from markdown, then
 * queued for embedding as a save is.
 */
export const writeNoteToolProgram = Effect.fn('writeNoteToolProgram')(
  function* (
    caller: Caller,
    input: WriteNoteToolInput,
  ): Effect.fn.Return<
    WrittenNote,
    McpToolRefused | McpToolQueryFailed | NoteCreateFailed
  > {
    const ref = input.about?.trim() ?? ''
    if (ref === '')
      return yield* new McpToolRefused({ message: NOTE_NEEDS_ABOUT })
    const about = yield* aboutProgram(caller.userId, ref)
    const title = input.title.trim()
    const { id } = yield* createNoteProgram(caller.userId, {
      about: {
        entityId: about.id,
        label: about.name,
        kind: about.kind,
        objectSlug: about.objectSlug ?? '',
      },
      noteKind: 'note',
      title,
      markdown: input.body,
      visibility: 'private',
      viaTokenId: caller.tokenId,
    })
    yield* enqueueSourceEmbedProgram(noteSource(id))
    return {
      id,
      title,
      filedUnder: {
        id: about.id,
        name: about.name,
        kind: about.kind,
        url: about.url,
      },
      visibleTo: 'only the token’s owner',
      url: recordUrl({ kind: 'note', id }, appOrigin()),
      note: 'Written: the note is in Spaces now, with no Review step. Only the token’s owner sees it until they share it from the note’s menu.',
    }
  },
)

// ---------------------------------------------------------------------------
// get_record

/** The token a note was written through, by id and name; null for any other. */
export const noteViaTokenProgram = Effect.fn('noteViaTokenProgram')(function* (
  noteId: string,
): Effect.fn.Return<
  { tokenId: string; name: string } | null,
  McpToolQueryFailed
> {
  const row = (yield* query(() =>
    db
      .select({ tokenId: apiToken.id, name: apiToken.name })
      .from(note)
      .innerJoin(apiToken, eq(apiToken.id, note.viaTokenId))
      .where(eq(note.entityId, noteId)),
  )).at(0)
  return row ?? null
})
