import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * The /tasks read carries the focused task, against the test
 * database. Done is a 50-row window ordered by `done_at desc`, so a Cmd-K
 * hit on a task closed long ago is not in it — the program must fetch that
 * task by id rather than hope. `listTasksProgram` rather than the server fn:
 * `requireUser` reads a request the suite has no way to build. Dynamic
 * imports: `@spaces/db` builds its pool from `DATABASE_URL` at import time,
 * and the setup file rewrites it per file.
 */

async function actorId(): Promise<string> {
  const { db } = await import('@spaces/db')
  const { user } = await import('@spaces/db/schema/auth')
  const [actor] = await db.select({ id: user.id }).from(user).limit(1)
  expect(actor).toBeTruthy()
  return actor.id
}

/** 51 closed tasks a minute apart, the oldest first; and one open task. */
async function seed() {
  const { db } = await import('@spaces/db')
  const { task } = await import('@spaces/db/schema/tasks')
  const actor = await actorId()
  const base = Date.parse('2026-09-01T12:00:00Z')
  const closed = await db
    .insert(task)
    .values(
      Array.from({ length: 51 }, (_, i) => ({
        content: `Closed ${i}`,
        assigneeId: actor,
        createdBy: actor,
        doneAt: new Date(base + i * 60_000),
      })),
    )
    .returning({ id: task.id, content: task.content })
  const oldest = closed.find((t) => t.content === 'Closed 0')
  expect(oldest).toBeTruthy()
  const [open] = await db
    .insert(task)
    .values({ content: 'Still open', assigneeId: actor, createdBy: actor })
    .returning({ id: task.id })
  return { oldest: oldest?.id ?? '', open: open.id }
}

async function list(input: {
  tab?: 'open' | 'done'
  assignee?: string
  about?: string
  cursor?: string
  focus?: string
}) {
  const { Effect } = await import('effect')
  const { listTasksProgram } = await import('./list')
  return Effect.runPromise(listTasksProgram({ tab: 'open', ...input }))
}

describe('listTasks with a focused task', () => {
  // One seed for the file: isolation truncates per file, not per test.
  let seeded = { oldest: '', open: '' }
  beforeAll(async () => {
    seeded = await seed()
  })

  it('returns a closed task that falls outside the first page of Done', async () => {
    const { oldest } = seeded

    const unfocused = await list({ tab: 'done' })
    expect(unfocused.rows).toHaveLength(50)
    expect(unfocused.rows.some((t) => t.id === oldest)).toBe(false)
    expect(unfocused.nextCursor).not.toBeNull()

    // Asked for on Open, a closed task puts the read on Done.
    const focused = await list({ tab: 'open', focus: oldest })
    expect(focused.tab).toBe('done')
    expect(focused.focus).toBe(oldest)
    expect(focused.rows).toHaveLength(51)
    // Appended last: it is older than every row on the page, so the
    // Done log still reads newest first.
    expect(focused.rows.at(-1)?.id).toBe(oldest)
    const doneAts = focused.rows.map((t) => t.doneAt ?? '')
    expect(doneAts).toEqual([...doneAts].sort().reverse())
  })

  it('pages Done by its cursor, the last page closing on the oldest', async () => {
    const { oldest } = seeded
    const first = await list({ tab: 'done' })
    const second = await list({
      tab: 'done',
      cursor: first.nextCursor ?? '',
    })
    expect(second.rows.map((t) => t.id)).toEqual([oldest])
    expect(second.nextCursor).toBeNull()
    // Open's count rides along on Done, under the same filters.
    expect(second.openCount).toBe(1)
  })

  it('does not duplicate a task the page already carries', async () => {
    const { open } = seeded
    const result = await list({ focus: open })
    expect(result.tab).toBe('open')
    expect(result.rows.filter((t) => t.id === open)).toHaveLength(1)
  })

  it('renders an unknown id as no focus at all', async () => {
    const result = await list({ tab: 'done', focus: randomUUID() })
    expect(result.focus).toBeNull()
    expect(result.tab).toBe('done')
    expect(result.rows).toHaveLength(50)
  })
})

describe('listTasks under Mine and under Everyone', () => {
  it('reads one member’s tasks by assignee, everyone’s without, and widens for a focused task Mine would hide', async () => {
    const { db } = await import('@spaces/db')
    const { task } = await import('@spaces/db/schema/tasks')
    const { user } = await import('@spaces/db/schema/auth')
    const me = await actorId()
    const kavya = randomUUID()
    await db.insert(user).values({
      id: kavya,
      name: 'Kavya Iyer',
      email: `kavya-${kavya}@fund.example`,
    })
    const rows = await db
      .insert(task)
      .values([
        { content: 'Mine to do', assigneeId: me, createdBy: me },
        { content: 'Kavya to do', assigneeId: kavya, createdBy: me },
      ])
      .returning({ id: task.id, content: task.content })
    const theirs = rows.find((r) => r.content === 'Kavya to do')?.id ?? ''

    const mine = await list({ assignee: me })
    const minePlain = mine.rows.map((t) => t.content)
    expect(minePlain).toContain('Mine to do')
    expect(minePlain).not.toContain('Kavya to do')
    expect(mine.openCount).toBe(mine.rows.length)
    expect(mine.team).toBe(true)

    const everyone = await list({})
    const other = everyone.rows.find((t) => t.content === 'Kavya to do')
    expect(everyone.rows.map((t) => t.content)).toEqual(
      expect.arrayContaining(['Mine to do', 'Kavya to do']),
    )
    // Each row names its assignee, for a page to print the others'.
    expect(other?.assigneeName).toBe('Kavya Iyer')

    const hit = await list({ assignee: me, focus: theirs })
    expect(hit.widened).toBe(true)
    expect(hit.rows.some((t) => t.id === theirs)).toBe(true)
  })
})

describe('listTasks about a record', () => {
  it('lists only the tasks linked to the record, open and done, and names it', async () => {
    const { db } = await import('@spaces/db')
    const { entity } = await import('@spaces/db/schema')
    const { task, taskEntity } = await import('@spaces/db/schema/tasks')
    const actor = await actorId()
    const [flent, other] = await db
      .insert(entity)
      .values([
        { kind: 'company', canonicalName: 'Flent' },
        { kind: 'company', canonicalName: 'Other Co' },
      ])
      .returning({ id: entity.id })
    const rows = await db
      .insert(task)
      .values([
        { content: 'Chase Flent', assigneeId: actor, createdBy: actor },
        {
          content: 'Closed on Flent',
          assigneeId: actor,
          createdBy: actor,
          doneAt: new Date(),
        },
        { content: 'Chase Other', assigneeId: actor, createdBy: actor },
        { content: 'Unlinked', assigneeId: actor, createdBy: actor },
      ])
      .returning({ id: task.id, content: task.content })
    const id = (content: string) =>
      rows.find((r) => r.content === content)?.id ?? ''
    await db.insert(taskEntity).values([
      { taskId: id('Chase Flent'), entityId: flent.id },
      { taskId: id('Closed on Flent'), entityId: flent.id },
      { taskId: id('Chase Other'), entityId: other.id },
    ])

    const open = await list({ about: flent.id })
    expect(open.rows.map((t) => t.content)).toEqual(['Chase Flent'])
    expect(open.about).toEqual({ id: flent.id, name: 'Flent', kind: 'company' })
    const done = await list({ tab: 'done', about: flent.id })
    expect(done.rows.map((t) => t.content)).toEqual(['Closed on Flent'])

    const everything = await list({})
    expect(everything.about).toBeNull()
    expect(everything.any).toBe(true)
    expect(everything.rows.map((t) => t.content)).toEqual(
      expect.arrayContaining(['Chase Flent', 'Chase Other', 'Unlinked']),
    )
  })
})
