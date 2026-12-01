import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  entity,
  entitySpace,
  interaction,
  link,
  note,
  space,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { notesList } from './list-rows'
import { filedLane } from './list-view'

/**
 * The Notes page's list: what it lists, what each tab counts, and the two
 * lanes a row reads off the query (where it is filed, and who wrote it
 * only when that is news).
 */

async function anEntity(
  kind: 'note' | 'company' | 'space',
  name: string,
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no entity')
  return row.id
}

async function aNote(
  title: string,
  opts: {
    kind?: 'note' | 'memo'
    visibility?: 'shared' | 'private'
    authorId?: string
  } = {},
): Promise<string> {
  const id = await anEntity('note', title)
  await db.insert(note).values({
    entityId: id,
    title,
    authorId: opts.authorId ?? FIXTURE_ACTOR.id,
    kind: opts.kind ?? 'note',
    visibility: opts.visibility ?? 'private',
    bodyMd: 'Body.',
  })
  return id
}

const carriedBy = (kind: 'email' | 'meeting' | 'call', noteId: string) =>
  db.insert(interaction).values({
    kind,
    subject: 'Carrier',
    occurredAt: new Date('2026-10-15T09:00:00.000Z'),
    noteId,
  })

async function aSpace(name: string): Promise<string> {
  const id = await anEntity('space', name)
  const slug = name.toLowerCase().replace(/\W+/g, '-')
  await db
    .insert(space)
    .values({ entityId: id, slug, path: slug.replace(/-/g, '_') })
  return id
}

const viewer = { id: FIXTURE_ACTOR.id }

describe('the Notes list', () => {
  it("leaves out an email's body and keeps a meeting's write-up and a plain note", async () => {
    const mail = await aNote('Re: Proposal')
    const writeUp = await aNote('Founder call')
    const plain = await aNote('Diligence thoughts')
    await carriedBy('email', mail)
    await carriedBy('meeting', writeUp)
    const listed = (await notesList({ viewer, tab: 'all' })).rows.map(
      (r) => r.id,
    )
    expect(listed).toContain(writeUp)
    expect(listed).toContain(plain)
    expect(listed).not.toContain(mail)
  })

  it('counts each tab and narrows the rows to the open one', async () => {
    // The file's database is shared across its cases: count from here.
    const before = (await notesList({ viewer, tab: 'all' })).counts
    const memo = await aNote('Mandate', { kind: 'memo' })
    const meeting = await aNote('Flent follow-up')
    const call = await aNote('Reference call')
    const plain = await aNote('Things to ask')
    const mail = await aNote('Re: Terms')
    await carriedBy('meeting', meeting)
    await carriedBy('call', call)
    await carriedBy('email', mail)

    const all = await notesList({ viewer, tab: 'all' })
    expect(all.counts).toEqual({
      all: before.all + 4,
      memos: before.memos + 1,
      'write-ups': before['write-ups'] + 2,
    })
    expect(all.rows).toHaveLength(all.counts.all)
    const memos = await notesList({ viewer, tab: 'memos' })
    const memoIds = memos.rows.map((r) => r.id)
    expect(memoIds).toContain(memo)
    expect(memoIds).not.toContain(plain)
    expect(memos.rows.every((r) => r.kind === 'memo')).toBe(true)
    // The counts are every tab's, whichever is open.
    expect(memos.counts).toEqual(all.counts)
    const writeUps = await notesList({ viewer, tab: 'write-ups' })
    const writeUpIds = writeUps.rows.map((r) => r.id)
    expect(writeUpIds).toEqual(expect.arrayContaining([meeting, call]))
    expect(writeUpIds).not.toContain(plain)
    expect(writeUpIds).not.toContain(mail)
    expect(writeUps.rows).toHaveLength(all.counts['write-ups'])
    expect(writeUps.rows.every((r) => r.writeUp)).toBe(true)
  })

  it('files a note under its records, then its spaces, or nothing', async () => {
    const filed = await aNote('Garuda diligence')
    const loose = await aNote('Pipeline hygiene')
    const company = await anEntity('company', 'Garuda Autonomy')
    const other = await anEntity('company', 'Aarogya Diagnostics')
    const sector = await aSpace('Notes list sector')
    await db.insert(link).values(
      [company, other].map((to) => ({
        fromEntityId: filed,
        toEntityId: to,
        relation: 'tagged_in' as const,
        source: 'manual' as const,
        createdBy: FIXTURE_ACTOR.id,
      })),
    )
    await db.insert(entitySpace).values({ entityId: filed, spaceId: sector })

    const { rows } = await notesList({ viewer, tab: 'all' })
    const row = rows.find((r) => r.id === filed)
    expect(row?.filed.map((f) => [f.name, f.kind])).toEqual([
      ['Aarogya Diagnostics', 'record'],
      ['Garuda Autonomy', 'record'],
      ['Notes list sector', 'space'],
    ])
    expect(filedLane(row?.filed ?? [])).toEqual({
      name: 'Aarogya Diagnostics',
      more: 2,
    })
    expect(filedLane(rows.find((r) => r.id === loose)?.filed ?? [])).toBe(null)
  })

  it('names a person only for a private note or someone else’s', async () => {
    const other = (
      await db
        .insert(user)
        .values({
          id: 'notes-list-other',
          name: 'Priya Raman',
          email: 'priya-notes-list@spaces.test',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!other) throw new Error('no user')
    const mine = await aNote('My shared note', { visibility: 'shared' })
    const privateNote = await aNote('My private note')
    const theirs = await aNote('Their shared note', {
      visibility: 'shared',
      authorId: other.id,
    })
    const hidden = await aNote('Their private note', { authorId: other.id })

    const { rows } = await notesList({ viewer, tab: 'all' })
    const person = (id: string) => rows.find((r) => r.id === id)?.person
    expect(person(mine)).toBe(null)
    expect(person(privateNote)).toBe('Only you')
    expect(person(theirs)).toBe('Priya Raman')
    // Someone else's private note is never listed at all.
    expect(rows.map((r) => r.id)).not.toContain(hidden)
  })
})
