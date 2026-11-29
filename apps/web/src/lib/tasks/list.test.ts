import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { TasksQuery } from './list'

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

async function list(input: Partial<TasksQuery>) {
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

/**
 * Five open tasks against a Wednesday, `2026-11-25`: two about Ohm Grid,
 * three about nothing, split between two members as assignee and maker.
 * Earlier cases leave their own tasks in the file's database, so each
 * assertion reads only these five.
 */
async function seedNarrowing() {
  const { db } = await import('@spaces/db')
  const { entity } = await import('@spaces/db/schema')
  const { task, taskEntity } = await import('@spaces/db/schema/tasks')
  const { user } = await import('@spaces/db/schema/auth')
  const me = await actorId()
  const sameer = randomUUID()
  await db.insert(user).values({
    id: sameer,
    name: 'Sameer Joshi',
    email: `sameer-${sameer}@fund.example`,
  })
  const [ohm] = await db
    .insert(entity)
    .values({ kind: 'company', canonicalName: 'Ohm Grid' })
    .returning({ id: entity.id })
  const rows = await db
    .insert(task)
    .values([
      {
        content: 'Second call with Ohm Grid on the discom pipeline',
        dueDate: '2026-11-30',
        assigneeId: me,
        createdBy: me,
      },
      {
        content: 'Ask for two discom references',
        dueDate: '2026-11-20',
        assigneeId: sameer,
        createdBy: sameer,
      },
      {
        content: 'Draft the annual LP letter',
        dueDate: '2026-11-25',
        assigneeId: me,
        createdBy: sameer,
      },
      {
        content: 'Book the Garuda secondary proceeds',
        dueDate: '2026-11-29',
        assigneeId: sameer,
        createdBy: me,
      },
      {
        content: 'Read the Keyhold deck',
        assigneeId: me,
        createdBy: me,
        // One statement stamps one instant: this one is made last.
        createdAt: new Date(Date.now() + 60_000),
      },
    ])
    .returning({ id: task.id, content: task.content })
  const id = (start: string) =>
    rows.find((r) => r.content.startsWith(start))?.id ?? ''
  await db.insert(taskEntity).values([
    { taskId: id('Second call'), entityId: ohm.id },
    { taskId: id('Ask for two'), entityId: ohm.id },
  ])
  const ours = new Set(rows.map((r) => r.content))
  /** The seeded tasks a read returned, by their first two words, in its order. */
  const read = (result: { rows: ReadonlyArray<{ content: string }> }) =>
    result.rows
      .filter((t) => ours.has(t.content))
      .map((t) => t.content.split(' ').slice(0, 2).join(' '))
  return { me, sameer, ohm: ohm.id, read }
}

describe('listTasks narrowed by the Filter panel', () => {
  const today = '2026-11-25'
  let seeded: Awaited<ReturnType<typeof seedNarrowing>>
  beforeAll(async () => {
    seeded = await seedNarrowing()
  })

  it('narrows to the tasks about a record, or about none, and counts what is left of the tab', async () => {
    const { ohm, read } = seeded
    const about = await list({ about: ohm, today })
    expect(read(about)).toEqual(['Ask for', 'Second call'])
    expect(about.rows).toHaveLength(2)
    expect(about.shown).toBe(2)
    expect(about.openCount).toBe(2)
    expect(about.total).toBeGreaterThan(2)
    expect(about.about?.name).toBe('Ohm Grid')

    const none = await list({ noRecord: true, today })
    expect(read(none)).toEqual(['Draft the', 'Book the', 'Read the'])
    expect(none.rows.every((t) => t.entities.length === 0)).toBe(true)
    // The two values of `About` are ORed.
    const either = await list({ about: ohm, noRecord: true, today })
    expect(read(either)).toHaveLength(5)
  })

  it('narrows to one assignee, and names them for the chip', async () => {
    const { me, sameer, ohm, read } = seeded
    const theirs = await list({ assignedTo: sameer, today })
    expect(read(theirs)).toEqual(['Ask for', 'Book the'])
    expect(theirs.named.assignedTo).toBe('Sameer Joshi')
    // Facets are ANDed: `Mine` and `Assigned to` someone else leave nothing.
    expect(
      read(await list({ assignee: me, assignedTo: sameer, today })),
    ).toEqual([])
    expect(read(await list({ about: ohm, assignedTo: sameer, today }))).toEqual(
      ['Ask for'],
    )
  })

  it('narrows Open by the due day against the reader’s today, and Done not at all', async () => {
    const { read } = seeded
    expect(read(await list({ due: ['overdue'], today }))).toEqual(['Ask for'])
    expect(read(await list({ due: ['today'], today }))).toEqual(['Draft the'])
    // `This week` is after today through Sunday, as its band.
    expect(read(await list({ due: ['week'], today }))).toEqual(['Book the'])
    expect(read(await list({ due: ['nodate'], today }))).toEqual(['Read the'])
    expect(read(await list({ due: ['overdue', 'week'], today }))).toEqual([
      'Ask for',
      'Book the',
    ])
    // Another reader's day moves the chips with it.
    expect(read(await list({ due: ['today'], today: '2026-11-29' }))).toEqual([
      'Book the',
    ])
    const done = await list({ tab: 'done', due: ['overdue'], today })
    expect(done.rows.length).toBeGreaterThan(0)
  })

  it('narrows to the tasks one member made', async () => {
    const { sameer, read } = seeded
    const made = await list({ madeBy: sameer, today })
    expect(read(made)).toEqual(['Ask for', 'Draft the'])
    expect(made.named.madeBy).toBe('Sameer Joshi')
    expect(read(await list({ madeBy: sameer, noRecord: true, today }))).toEqual(
      ['Draft the'],
    )
  })

  it('orders Open by the sort it is asked for', async () => {
    const { read } = seeded
    expect(read(await list({ sort: 'latest', today }))).toEqual([
      'Second call',
      'Book the',
      'Draft the',
      'Ask for',
      'Read the',
    ])
    expect(read(await list({ sort: 'newest', today })).at(0)).toBe('Read the')
  })
})

describe('listTasks searched', () => {
  it('finds the open tasks that hold a word, by its start while it is typed, and leaves Open’s count alone', async () => {
    const { db } = await import('@spaces/db')
    const { task } = await import('@spaces/db/schema/tasks')
    const me = await actorId()
    await db.insert(task).values([
      {
        // A name of its own: the cases above leave an Ohm Grid task here.
        content: 'Second call with Voltra Grid',
        assigneeId: me,
        createdBy: me,
      },
      { content: 'Ask Voltra for references', assigneeId: me, createdBy: me },
      {
        content: 'Voltra Grid closed note',
        assigneeId: me,
        createdBy: me,
        doneAt: new Date(),
      },
      { content: 'Draft the LP letter', assigneeId: me, createdBy: me },
    ])
    const words = (r: { rows: ReadonlyArray<{ content: string }> }) =>
      r.rows.map((t) => t.content).sort()

    const found = await list({ q: 'voltra' })
    expect(words(found)).toEqual([
      'Ask Voltra for references',
      'Second call with Voltra Grid',
    ])
    expect(found.shown).toBe(2)
    expect(found.openCount).toBe(found.total)
    expect(found.openCount).toBeGreaterThan(2)

    // A word's start finds it, every word must, and the stem reads plurals.
    expect(words(await list({ q: 'Voltra Gr' }))).toEqual([
      'Second call with Voltra Grid',
    ])
    expect(words(await list({ q: 'voltra refer' }))).toEqual([
      'Ask Voltra for references',
    ])
    // Typed punctuation is never query syntax.
    expect(words(await list({ q: 'voltra & !(gr' }))).toEqual([
      'Second call with Voltra Grid',
    ])
    expect(words(await list({ q: 'zebra' }))).toEqual([])

    const done = await list({ tab: 'done', q: 'voltra' })
    expect(words(done)).toEqual(['Voltra Grid closed note'])
    expect(done.shown).toBe(1)
  })
})
