import { describe, expect, it } from 'vitest'

/**
 * A record's Tasks section reads five of its open tasks, soonest first and
 * dateless last, with the count of all of them, against the test database.
 * Dynamic imports: `@spaces/db` builds its pool from `DATABASE_URL` at
 * import time, and the setup file rewrites it per file.
 */

describe('entityTasksProgram', () => {
  it('reads five open tasks soonest first, counts all seven, and carries the other records', async () => {
    const { Effect } = await import('effect')
    const { db } = await import('@spaces/db')
    const { entity } = await import('@spaces/db/schema')
    const { user } = await import('@spaces/db/schema/auth')
    const { task, taskEntity } = await import('@spaces/db/schema/tasks')
    const { entityTasksProgram } = await import('./entity-tasks')
    const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
    expect(actor).toBeTruthy()
    const me = actor?.id ?? ''

    const [grid, other] = await db
      .insert(entity)
      .values([
        { kind: 'company', canonicalName: 'Ohm Grid' },
        { kind: 'company', canonicalName: 'Other Co' },
      ])
      .returning({ id: entity.id })
    const open = (content: string, dueDate: string | null) => ({
      content,
      dueDate,
      assigneeId: me,
      createdBy: me,
    })
    const rows = await db
      .insert(task)
      .values([
        open('No day', null),
        open('Dec', '2026-12-10'),
        open('Late', '2026-11-20'),
        open('Next week', '2026-12-02'),
        open('Tomorrow', '2026-11-30'),
        open('Also no day', null),
        open('Week', '2026-12-01'),
        { ...open('Closed', '2026-11-01'), doneAt: new Date() },
        open('Elsewhere', '2026-11-01'),
      ])
      .returning({ id: task.id, content: task.content })
    await db.insert(taskEntity).values([
      ...rows
        .filter((r) => r.content !== 'Elsewhere')
        .map((r) => ({ taskId: r.id, entityId: grid.id })),
      {
        taskId: rows.find((r) => r.content === 'Week')?.id ?? '',
        entityId: other.id,
      },
      {
        taskId: rows.find((r) => r.content === 'Elsewhere')?.id ?? '',
        entityId: other.id,
      },
    ])

    const read = await Effect.runPromise(entityTasksProgram(grid.id))
    expect(read.total).toBe(7)
    expect(read.rows.map((t) => t.content)).toEqual([
      'Late',
      'Tomorrow',
      'Week',
      'Next week',
      'Dec',
    ])
    const week = read.rows.find((t) => t.content === 'Week')
    expect(week?.entities.map((e) => e.name).sort()).toEqual([
      'Ohm Grid',
      'Other Co',
    ])
    expect(week?.assigneeId).toBe(me)
    expect(week?.doneAt).toBeNull()
  })
})
