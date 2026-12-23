import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, entitySpace, note } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { user } from '@spaces/db/schema/auth'
import { NoteNotFound } from '#/lib/notes/delete'
import { noteFilingMessage } from '#/lib/notes/filing'
import { createSpaceRow } from '#/lib/server/shared'
import { tagIntoSpaceProgram, untagFromSpaceProgram } from './hand-tag'
import { tagManyProgram, TagManyRefused } from './tag-many'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * Filing a note into a space by hand is read-gated as filing it under a
 * record is: another member's private note answers "Note not found" and no
 * `entity_space` row moves, while its author, and anyone with a shared note,
 * still files.
 */

const me = FIXTURE_ACTOR.id

async function otherMember(): Promise<string> {
  const tag = randomUUID().slice(0, 8)
  const row = (
    await db
      .insert(user)
      .values({
        id: `hand-tag-${tag}`,
        name: 'The Other Partner',
        email: `hand-tag-${tag}@spaces.test`,
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('user insert returned nothing')
  return row.id
}

async function aNote(
  authorId: string,
  visibility: 'shared' | 'private',
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Diligence', createdBy: authorId })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db
    .insert(note)
    .values({ entityId: row.id, title: 'Diligence', authorId, visibility })
  return row.id
}

const spacesOf = async (entityId: string) =>
  (
    await db
      .select({ s: entitySpace.spaceId })
      .from(entitySpace)
      .where(eq(entitySpace.entityId, entityId))
  ).map((r) => r.s)

describe('a note filed into a space by hand', () => {
  it('refuses another member’s private note, to tag and to untag, and moves no row', async () => {
    const other = await otherMember()
    const sp = await createSpaceRow('Property ops', null, me)
    const filed = await createSpaceRow('Proptech', null, me)
    const id = await aNote(other, 'private')
    await db
      .insert(entitySpace)
      .values({ entityId: id, spaceId: filed, source: 'manual' })

    const tag = await Effect.runPromise(
      Effect.flip(
        tagIntoSpaceProgram({ entityId: id, spaceId: sp, actorId: me }),
      ),
    )
    expect(tag).toBeInstanceOf(NoteNotFound)
    expect(noteFilingMessage(tag)).toBe('Note not found')
    expect(tag.message).toBe('Note not found')

    const untag = await Effect.runPromise(
      Effect.flip(
        untagFromSpaceProgram({ entityId: id, spaceId: filed, actorId: me }),
      ),
    )
    expect(untag).toBeInstanceOf(NoteNotFound)
    expect(await spacesOf(id)).toEqual([filed])

    const many = await Effect.runPromise(
      Effect.flip(tagManyProgram(me, { spaceId: sp, entityIds: [id] })),
    )
    expect(many).toBeInstanceOf(TagManyRefused)
    expect(many.message).toBe('Note not found')
    expect(await spacesOf(id)).toEqual([filed])
  })

  it('files the author’s private note and a shared note, and unfiles them', async () => {
    const other = await otherMember()
    const sp = await createSpaceRow('Property ops', null, me)
    const mine = await aNote(me, 'private')
    const shared = await aNote(other, 'shared')

    for (const id of [mine, shared]) {
      await Effect.runPromise(
        tagIntoSpaceProgram({ entityId: id, spaceId: sp, actorId: me }),
      )
      expect(await spacesOf(id)).toEqual([sp])
      await Effect.runPromise(
        untagFromSpaceProgram({ entityId: id, spaceId: sp, actorId: me }),
      )
      expect(await spacesOf(id)).toEqual([])
    }
  })
})

describe('filing a record where it is already filed', () => {
  it('leaves the history as it was, by the single add and the bulk add', async () => {
    const sp = await createSpaceRow('Climate', null, me)
    const id = await aNote(me, 'shared')
    const filing = { entityId: id, spaceId: sp, actorId: me }
    const history = () =>
      db
        .select({ id: activity.id })
        .from(activity)
        .where(eq(activity.subjectEntityId, id))

    await Effect.runPromise(tagIntoSpaceProgram(filing))
    const after = await history()
    expect(after).toHaveLength(1)

    await Effect.runPromise(tagIntoSpaceProgram(filing))
    const many = await Effect.runPromise(
      tagManyProgram(me, { entityIds: [id], spaceId: sp }),
    )

    expect(many.tagged).toEqual([])
    expect(await history()).toEqual(after)
    expect(await spacesOf(id)).toEqual([sp])
  })
})
