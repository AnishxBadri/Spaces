import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Unfiling a note from its rail, and the toast's Undo, against the
 * database: `unfileWithUndo` on the note's `noteFileUnder`, with each server
 * fn standing in as the program its handler runs for one user. A record
 * filing is the note's `tagged_in` link, a space filing its `entity_space`
 * row; Undo puts back the same row through the popover's own write.
 * Imports are dynamic: `@spaces/db` builds its pool from `DATABASE_URL` at
 * import time, and the test setup rewrites it per file.
 */

const actor = vi.hoisted(() => ({ id: '' }))

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { error: vi.fn(), message: vi.fn() }),
)
vi.mock('sonner', () => ({ toast }))

vi.mock('#/lib/server-fns', async () => {
  const { db } = await import('@spaces/db')
  const { fileNoteAgainstProgram, unfileNoteFromProgram } =
    await import('#/lib/notes/filing')
  const { tagByHand, untagByHand } = await import('#/lib/spaces/tag')
  type Note = { data: { id: string; targetId: string } }
  type Space = { data: { entityId: string; spaceId: string } }
  return {
    fileNoteAgainst: ({ data }: Note) =>
      Effect.runPromise(
        fileNoteAgainstProgram(actor.id, data.id, data.targetId),
      ),
    unfileNoteFrom: ({ data }: Note) =>
      Effect.runPromise(
        unfileNoteFromProgram(actor.id, data.id, data.targetId),
      ),
    tagIntoSpace: ({ data }: Space) =>
      db.transaction((tx) => tagByHand(tx, { ...data, actorId: actor.id })),
    untagFromSpace: ({ data }: Space) =>
      db.transaction((tx) => untagByHand(tx, { ...data, actorId: actor.id })),
    getNoteFileUnderOptions: () => Promise.resolve({ filed: [], bands: [] }),
  }
})

async function mint(kind: 'note' | 'company' | 'space', name: string) {
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name, createdBy: actor.id })
      .returning({ id: entity.id })
  ).at(0)
  if (row === undefined) throw new Error(`no ${kind} minted`)
  return row.id
}

/** A note filed under one company and one space, as the rail starts it. */
async function filedNote() {
  const { db } = await import('@spaces/db')
  const { company, entitySpace, link, note, space } =
    await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const me = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (me === undefined) throw new Error('the seed has no user')
  actor.id = me.id
  const noteId = await mint('note', 'Garuda — diligence')
  await db
    .insert(note)
    .values({ entityId: noteId, title: 'Garuda — diligence', authorId: me.id })
  const companyId = await mint('company', 'Garuda Autonomy')
  await db.insert(company).values({ entityId: companyId })
  const spaceId = await mint('space', 'Defence autonomy')
  // One space per test in one file's database: the slug is the id's own.
  const slug = `defence_${spaceId.slice(0, 8)}`
  await db.insert(space).values({ entityId: spaceId, slug, path: slug })
  await db.insert(link).values({
    fromEntityId: noteId,
    toEntityId: companyId,
    relation: 'tagged_in',
    source: 'manual',
    createdBy: me.id,
  })
  await db
    .insert(entitySpace)
    .values({ entityId: noteId, spaceId, createdBy: me.id })
  return { noteId, companyId, spaceId }
}

/** Where the note is filed: its `tagged_in` targets, then its spaces. */
async function filedUnder(noteId: string) {
  const { db } = await import('@spaces/db')
  const { entitySpace, link } = await import('@spaces/db/schema')
  const { and, eq } = await import('drizzle-orm')
  const records = await db
    .select({ id: link.toEntityId })
    .from(link)
    .where(and(eq(link.fromEntityId, noteId), eq(link.relation, 'tagged_in')))
  const spaces = await db
    .select({ id: entitySpace.spaceId })
    .from(entitySpace)
    .where(eq(entitySpace.entityId, noteId))
  return {
    records: records.map((r) => r.id),
    spaces: spaces.map((s) => s.id),
  }
}

/** The history lines about one subject, oldest first. */
async function history(subjectId: string) {
  const { db } = await import('@spaces/db')
  const { activity } = await import('@spaces/db/schema/activity')
  const { asc, eq } = await import('drizzle-orm')
  const rows = await db
    .select({ verb: activity.verb })
    .from(activity)
    .where(eq(activity.subjectEntityId, subjectId))
    .orderBy(asc(activity.at))
  return rows.map((r) => r.verb)
}

/** The toast's Undo, as its button would call it, and what it said. */
function lastToast() {
  const call = toast.mock.calls.at(-1)
  if (call === undefined) throw new Error('no toast')
  const [message, options] = call
  const onClick: unknown = Reflect.get(
    Reflect.get(options ?? {}, 'action') ?? {},
    'onClick',
  )
  if (typeof onClick !== 'function') throw new Error('no Undo')
  return { message, undo: () => Reflect.apply(onClick, null, []) }
}

/** Until the Undo's write has landed: it is fired, not awaited. */
async function landed(check: () => Promise<boolean>) {
  await vi.waitFor(async () => {
    expect(await check()).toBe(true)
  })
}

beforeEach(() => {
  toast.mockClear()
  toast.error.mockClear()
})

describe('unfiling a note, and Undo', () => {
  it('unfiles it from a record, and Undo files it under the record again', async () => {
    const { unfileWithUndo } = await import('#/components/files/unfile')
    const { noteFileUnder } = await import('#/lib/notes/file-under-writes')
    const { noteId, companyId, spaceId } = await filedNote()
    const refresh = vi.fn(() => Promise.resolve())

    const done = await unfileWithUndo({
      source: noteFileUnder(noteId),
      target: { kind: 'record', entityId: companyId },
      name: 'Garuda Autonomy',
      refresh,
    })
    expect(done).toBe(true)
    // The record filing goes; the space filing is a different row and stays.
    expect(await filedUnder(noteId)).toEqual({
      records: [],
      spaces: [spaceId],
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    const shown = lastToast()
    expect(shown.message).toBe('Unfiled from Garuda Autonomy')
    expect(await history(companyId)).toEqual(['note.unfiled'])

    shown.undo()
    await landed(
      async () => (await filedUnder(noteId)).records.at(0) === companyId,
    )
    expect(await filedUnder(noteId)).toEqual({
      records: [companyId],
      spaces: [spaceId],
    })
    expect(await history(companyId)).toEqual(['note.unfiled', 'note.filed'])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('unfiles it from a space, and Undo files it in the space again', async () => {
    const { unfileWithUndo } = await import('#/components/files/unfile')
    const { noteFileUnder } = await import('#/lib/notes/file-under-writes')
    const { noteId, companyId, spaceId } = await filedNote()

    await unfileWithUndo({
      source: noteFileUnder(noteId),
      target: { kind: 'space', entityId: spaceId },
      name: 'Defence autonomy',
      refresh: () => Promise.resolve(),
    })
    expect(await filedUnder(noteId)).toEqual({
      records: [companyId],
      spaces: [],
    })
    const shown = lastToast()
    expect(shown.message).toBe('Unfiled from Defence autonomy')
    expect(await history(noteId)).toEqual(['space.untagged'])

    shown.undo()
    await landed(async () => (await filedUnder(noteId)).spaces.length === 1)
    expect(await filedUnder(noteId)).toEqual({
      records: [companyId],
      spaces: [spaceId],
    })
    expect(await history(noteId)).toEqual(['space.untagged', 'space.tagged'])
    expect(toast.error).not.toHaveBeenCalled()
  })
})
