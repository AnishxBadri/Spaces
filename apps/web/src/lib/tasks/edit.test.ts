import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'

/**
 * The task window's save against the test database. Dynamic imports:
 * `@spaces/db` builds its pool from `DATABASE_URL` at import time, and the
 * setup file rewrites it per file.
 */

describe('editTaskProgram', () => {
  it('changes the words, the day, the assignee and the records in one write', async () => {
    const { db } = await import('@spaces/db')
    const { user } = await import('@spaces/db/schema/auth')
    const { entity } = await import('@spaces/db/schema')
    const { task, taskEntity } = await import('@spaces/db/schema/tasks')
    const { eq } = await import('drizzle-orm')
    const { createTaskProgram } = await import('./create')
    const { editTaskProgram } = await import('./edit')

    const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
    if (!actor) throw new Error('seed is missing its user')
    const other = randomUUID()
    await db
      .insert(user)
      .values({ id: other, name: 'Priya Nair', email: `${other}@fund.test` })
    const made = await db
      .insert(entity)
      .values([
        { kind: 'company', canonicalName: 'Ohm Grid' },
        { kind: 'person', canonicalName: 'Sneha Kulkarni' },
        { kind: 'deal', canonicalName: 'Ohm Grid seed' },
      ])
      .returning({ id: entity.id })
    const [kept, dropped, added] = [made.at(0), made.at(1), made.at(2)]
    if (!kept || !dropped || !added) throw new Error('no records')

    const { id } = await Effect.runPromise(
      createTaskProgram({
        content: 'Second call with Ohm Grid',
        dueDate: '2026-11-28',
        assigneeId: actor.id,
        createdBy: actor.id,
        entityIds: [kept.id, dropped.id],
      }),
    )
    const keptLink = await db
      .select({ id: taskEntity.id })
      .from(taskEntity)
      .where(eq(taskEntity.entityId, kept.id))

    await Effect.runPromise(
      editTaskProgram({
        id,
        content: 'Second call with Ohm Grid — discom pipeline',
        dueDate: '2026-11-30',
        assigneeId: other,
        entityIds: [kept.id, added.id],
      }),
    )

    const rows = await db.select().from(task).where(eq(task.id, id))
    expect(rows.map((r) => [r.content, r.dueDate, r.assigneeId])).toEqual([
      ['Second call with Ohm Grid — discom pipeline', '2026-11-30', other],
    ])
    const links = await db
      .select({ id: taskEntity.id, entityId: taskEntity.entityId })
      .from(taskEntity)
      .where(eq(taskEntity.taskId, id))
    expect(links.map((l) => l.entityId).sort()).toEqual(
      [kept.id, added.id].sort(),
    )
    // The link that stayed is the same row, not a rewrite.
    expect(links.find((l) => l.entityId === kept.id)?.id).toBe(
      keptLink.at(0)?.id,
    )
  })
})

describe('setTaskDoneProgram', () => {
  it('keeps the first close time over every sequence of done and reopen', async () => {
    const { db } = await import('@spaces/db')
    const { user } = await import('@spaces/db/schema/auth')
    const { task } = await import('@spaces/db/schema/tasks')
    const { eq } = await import('drizzle-orm')
    const { createTaskProgram } = await import('./create')
    const { setTaskDoneProgram } = await import('./edit')

    const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
    if (!actor) throw new Error('seed is missing its user')
    const doneAt = async (id: string) =>
      (
        await db
          .select({ doneAt: task.doneAt })
          .from(task)
          .where(eq(task.id, id))
      ).at(0)?.doneAt ?? null

    const sequences: Array<Array<boolean>> = [[]]
    for (let len = 1; len <= 4; len++)
      for (const prefix of sequences.filter((s) => s.length === len - 1))
        for (const done of [true, false]) sequences.push([...prefix, done])

    for (const seq of sequences) {
      const { id } = await Effect.runPromise(
        createTaskProgram({
          content: `Chase the Halden Labs term sheet ${seq.join(' ')}`,
          dueDate: null,
          assigneeId: actor.id,
          createdBy: actor.id,
          entityIds: [],
        }),
      )
      let closedAt: Date | null = null
      for (const done of seq) {
        await Effect.runPromise(setTaskDoneProgram(id, done))
        const now = await doneAt(id)
        const label = `${seq.join(',')} at ${String(done)}`
        if (!done) expect(now, label).toBeNull()
        else if (closedAt !== null) expect(now, label).toEqual(closedAt)
        else expect(now, label).toBeInstanceOf(Date)
        closedAt = now
        // Space the calls apart, so a re-close that moved the time shows.
        await new Promise((r) => setTimeout(r, 2))
      }
    }
  })

  it('refuses a task that is gone', async () => {
    const { setTaskDoneProgram } = await import('./edit')
    await expect(
      Effect.runPromise(setTaskDoneProgram(randomUUID(), true)),
    ).rejects.toThrow('Task not found')
  })
})
