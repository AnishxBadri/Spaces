import { Effect, Exit } from 'effect'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { entity, note } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { notesList } from './list-rows'
import { starNoteProgram } from './star'

/**
 * A star is the member's own: it shows on their list and on no one else's,
 * and a member cannot star a note they may not read.
 */

async function aNote(
  title: string,
  visibility: 'shared' | 'private',
  authorId: string,
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: title })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no entity')
  await db
    .insert(note)
    .values({ entityId: row.id, title, authorId, visibility, bodyMd: 'Body.' })
  return row.id
}

const star = (viewer: { id: string }, id: string, on: boolean) =>
  Effect.runPromiseExit(starNoteProgram(viewer, id, on))

describe('a star on a note', () => {
  it('is the member’s own, and only on a note they may read', async () => {
    const me = { id: FIXTURE_ACTOR.id }
    const other = (
      await db
        .insert(user)
        .values({
          id: 'note-star-other',
          name: 'Priya Raman',
          email: 'priya-note-star@spaces.test',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!other) throw new Error('no user')
    const shared = await aNote('Mandate', 'shared', me.id)
    const theirs = await aNote('Their private note', 'private', other.id)

    expect(Exit.isSuccess(await star(me, shared, true))).toBe(true)
    const starredAt = async (viewer: { id: string }, id: string) =>
      (await notesList({ viewer, tab: 'all' })).rows.find((r) => r.id === id)
        ?.starredAt
    expect(await starredAt(me, shared)).toEqual(expect.any(String))
    // The other member reads the same note, unstarred.
    expect(await starredAt(other, shared)).toBe(null)

    // Starring twice keeps the first star; unstarring is the reader's alone.
    const first = await starredAt(me, shared)
    await star(me, shared, true)
    expect(await starredAt(me, shared)).toBe(first)
    expect(Exit.isSuccess(await star(other, shared, true))).toBe(true)
    await star(me, shared, false)
    expect(await starredAt(me, shared)).toBe(null)
    expect(await starredAt(other, shared)).toEqual(expect.any(String))

    // Someone else's private note answers as if it were not there.
    const refused = await star(me, theirs, true)
    expect(Exit.isFailure(refused)).toBe(true)
    expect(Exit.isFailure(refused) ? String(refused.cause) : '').toContain(
      'NoteNotFound',
    )
  })
})
