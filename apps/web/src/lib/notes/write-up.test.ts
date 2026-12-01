import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { entity, interaction, note, suggestion } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { noteWriteUpProgram } from './write-up'

/**
 * A write-up's sheet read against the test database: its meeting and its
 * pending action items reach a reader of the note, and nothing of either
 * reaches a reader the note is private from.
 */

async function anEntity(kind: 'note' | 'company', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no entity')
  return row.id
}

describe('noteWriteUpProgram', () => {
  it('hands the meeting and pending items to a reader of the note only', async () => {
    const company = await anEntity('company', 'Flent')
    const writeUp = await anEntity('note', 'Flent follow-up')
    await db.insert(note).values({
      entityId: writeUp,
      title: 'Flent follow-up',
      authorId: FIXTURE_ACTOR.id,
      visibility: 'private',
      bodyMd: 'The bridge closes on the 30th.',
    })
    const meeting = (
      await db
        .insert(interaction)
        .values({
          kind: 'meeting',
          subject: 'Flent',
          occurredAt: new Date('2026-10-13T15:00:00.000Z'),
          noteId: writeUp,
        })
        .returning({ id: interaction.id })
    ).at(0)
    if (!meeting) throw new Error('no meeting')
    await db.insert(suggestion).values({
      entityId: company,
      kind: 'task',
      payload: {
        title: 'Send our pro rata answer',
        due: '2026-10-16',
        entity_id: company,
      },
      refs: [`interaction:${meeting.id}`, `note:${writeUp}`],
      proposedByType: 'system',
    })
    const other = (
      await db
        .insert(user)
        .values({
          id: 'write-up-other',
          name: 'Priya Raman',
          email: 'priya-write-up@spaces.test',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!other) throw new Error('no user')

    const mine = await Effect.runPromise(
      noteWriteUpProgram(FIXTURE_ACTOR.id, writeUp),
    )
    expect(mine?.meeting.id).toBe(meeting.id)
    expect(mine?.items.map((i) => [i.title, i.due])).toEqual([
      ['Send our pro rata answer', '2026-10-16'],
    ])
    expect(
      await Effect.runPromise(noteWriteUpProgram(other.id, writeUp)),
    ).toBeNull()
  })
})
