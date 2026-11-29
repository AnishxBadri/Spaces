import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, interaction, note, suggestion } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { task } from '@spaces/db/schema/tasks'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { deleteEntityProgram } from '@spaces/core/writes/entities/delete'
import { acceptProgram, rejectProgram } from '#/lib/ai/propose'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { actionItemsProgram } from './action-items'
import { listTasksProgram } from './list'

/**
 * A task made from a write-up's action item keeps its write-up while the
 * note lives, and the `Action items` band over Tasks holds the pending
 * items whose task would be the reader's.
 */

async function aMember(name: string): Promise<string> {
  const [row] = await db
    .insert(user)
    .values({
      id: crypto.randomUUID(),
      name,
      email: `${crypto.randomUUID()}@fund.example`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning({ id: user.id })
  return row.id
}

/** A company, a shared write-up by `authorId` and the meeting it writes up. */
async function aWriteUp(authorId: string, title: string) {
  const company = await resolveEntity({
    kind: 'company',
    name: `Ohm Grid ${crypto.randomUUID().slice(0, 8)}`,
    source: { class: 'manual' },
  })
  const [n] = await db
    .insert(entity)
    .values({ kind: 'note', canonicalName: title })
    .returning({ id: entity.id })
  await db
    .insert(note)
    .values({ entityId: n.id, authorId, title, visibility: 'shared' })
  const [m] = await db
    .insert(interaction)
    .values({
      kind: 'meeting',
      subject: title,
      noteId: n.id,
      occurredAt: new Date(),
    })
    .returning({ id: interaction.id })
  return { companyId: company.entityId, noteId: n.id, meetingId: m.id }
}

/** One action item as the extractor proposes it: citing the note and the meeting. */
async function anItem(
  w: { companyId: string; noteId: string; meetingId: string },
  title: string,
  assigneeId: string,
): Promise<string> {
  const [s] = await db
    .insert(suggestion)
    .values({
      entityId: w.companyId,
      kind: 'task',
      payload: {
        title,
        due: '2026-11-27',
        entity_id: w.companyId,
        assignee_id: assigneeId,
      },
      refs: [`note:${w.noteId}`, `interaction:${w.meetingId}`],
      proposedByType: 'system',
    })
    .returning({ id: suggestion.id })
  return s.id
}

const accept = (id: string) =>
  Effect.runPromise(acceptProgram(id, { type: 'user', id: FIXTURE_ACTOR.id }))

describe('a task from a write-up', () => {
  it('stores the write-up it came from, and the list names it to its reader', async () => {
    const w = await aWriteUp(FIXTURE_ACTOR.id, 'Ohm Grid — first call')
    const id = await anItem(w, 'Send the tariff model', FIXTURE_ACTOR.id)

    const accepted = await accept(id)
    if (accepted.kind !== 'task') throw new Error('expected a task accept')
    const row = (
      await db.select().from(task).where(eq(task.id, accepted.taskId))
    ).at(0)
    expect(row?.sourceNoteId).toBe(w.noteId)

    const read = await Effect.runPromise(
      listTasksProgram({ tab: 'open', reader: FIXTURE_ACTOR.id }),
    )
    expect(read.rows.find((t) => t.id === accepted.taskId)?.writeUp).toEqual({
      id: w.noteId,
      title: 'Ohm Grid — first call',
    })
  })

  it('outlives its write-up: deleting the note leaves the task with no source', async () => {
    const w = await aWriteUp(FIXTURE_ACTOR.id, 'Nadi Bio — diligence')
    const accepted = await accept(
      await anItem(w, 'Ask for the stage-1 numbers', FIXTURE_ACTOR.id),
    )
    if (accepted.kind !== 'task') throw new Error('expected a task accept')

    expect(await Effect.runPromise(deleteEntityProgram(w.noteId))).toEqual({
      deleted: true,
    })
    const row = (
      await db.select().from(task).where(eq(task.id, accepted.taskId))
    ).at(0)
    expect(row).toMatchObject({
      content: 'Ask for the stage-1 numbers',
      sourceNoteId: null,
    })
    const read = await Effect.runPromise(
      listTasksProgram({ tab: 'open', reader: FIXTURE_ACTOR.id }),
    )
    expect(read.rows.find((t) => t.id === accepted.taskId)?.writeUp).toBeNull()
  })
})

describe('actionItemsProgram', () => {
  it('holds only the reader’s pending items under Mine', async () => {
    const sameer = await aMember('Sameer Joshi')
    const mine = await aWriteUp(FIXTURE_ACTOR.id, 'Ohm Grid — first call')
    const theirs = await aWriteUp(sameer, 'Anant Storage — intro')
    const open = await anItem(
      mine,
      'Send Sneha the tariff model',
      FIXTURE_ACTOR.id,
    )
    const skipped = await anItem(mine, 'Book the site visit', FIXTURE_ACTOR.id)
    await Effect.runPromise(
      rejectProgram(skipped, { type: 'user', id: FIXTURE_ACTOR.id }),
    )
    const other = await anItem(theirs, 'Share the tariff order', sameer)

    const ids = async (assignee: string | undefined) =>
      (
        await Effect.runPromise(actionItemsProgram(FIXTURE_ACTOR.id, assignee))
      ).map((i) => i.id)
    expect(await ids(FIXTURE_ACTOR.id)).toEqual([open])
    expect(await ids(undefined)).toEqual([open, other])
    expect(
      (
        await Effect.runPromise(actionItemsProgram(FIXTURE_ACTOR.id, undefined))
      ).at(0)?.writeUp,
    ).toEqual({ id: mine.noteId, title: 'Ohm Grid — first call' })
  })
})
