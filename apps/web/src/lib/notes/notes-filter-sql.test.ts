import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  entity,
  entitySpace,
  interaction,
  link,
  note,
  space,
  suggestion,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { notesList } from './list-rows'
import { notesFacetsProgram } from './notes-facets'
import { NO_NOTES_FILTERS } from './notes-filter'
import type { NotesFilters } from './notes-filter'

/**
 * The Notes page's filters and search against the test database: each
 * facet narrows the list to the notes it names, and the count its chip
 * prints is the number of rows the list then shows.
 */

const viewer = { id: FIXTURE_ACTOR.id }

async function anEntity(
  kind: 'note' | 'company' | 'space' | 'document',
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

async function aPerson(name: string, emails: Array<string>): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'person', canonicalName: name, values: { emails } })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no person')
  return row.id
}

async function aMember(id: string): Promise<string> {
  await db
    .insert(user)
    .values({ id, name: 'Priya Raman', email: `${id}@spaces.test` })
  return id
}

async function aNote(
  title: string,
  opts: {
    visibility?: 'shared' | 'private'
    authorId?: string
    body?: string
  } = {},
): Promise<string> {
  const id = await anEntity('note', title)
  await db.insert(note).values({
    entityId: id,
    title,
    authorId: opts.authorId ?? FIXTURE_ACTOR.id,
    visibility: opts.visibility ?? 'shared',
    bodyMd: opts.body ?? 'Body.',
  })
  return id
}

const linked = (from: string, to: string, relation: 'tagged_in' | 'mentions') =>
  db.insert(link).values({
    fromEntityId: from,
    toEntityId: to,
    relation,
    source: 'manual',
    createdBy: FIXTURE_ACTOR.id,
  })

async function listed(
  filters: Partial<NotesFilters>,
  q = '',
  reader: { readonly id: string } = viewer,
): Promise<Array<string>> {
  const { rows } = await notesList({
    viewer: reader,
    tab: 'all',
    filters: { ...NO_NOTES_FILTERS, ...filters },
    q,
  })
  return rows.map((r) => r.id)
}

const facets = (
  filters: Partial<NotesFilters> = {},
  q = '',
  reader: { readonly id: string } = viewer,
) =>
  Effect.runPromise(
    notesFacetsProgram({
      viewer: reader,
      tab: 'all',
      q,
      filters: { ...NO_NOTES_FILTERS, ...filters },
    }),
  )

describe('the Notes filters', () => {
  it('narrows to what a note is filed under, or to the unfiled', async () => {
    const company = await anEntity('company', 'Garuda Autonomy')
    const sector = await anEntity('space', 'Deeptech filter sector')
    await db
      .insert(space)
      .values({ entityId: sector, slug: 'deeptech', path: 'deeptech' })
    const onRecord = await aNote('Garuda diligence')
    const inSpace = await aNote('Sector thesis')
    const loose = await aNote('Things to ask')
    await linked(onRecord, company, 'tagged_in')
    await db.insert(entitySpace).values({ entityId: inSpace, spaceId: sector })

    expect(await listed({ under: company })).toEqual([onRecord])
    expect(await listed({ under: sector })).toEqual([inSpace])
    const unfiled = await listed({ unfiled: true })
    expect(unfiled).toContain(loose)
    expect(unfiled).not.toContain(onRecord)
    expect(unfiled).not.toContain(inSpace)
    // One facet: a record and `Unfiled` together read either.
    expect(await listed({ under: company, unfiled: true })).toEqual(
      expect.arrayContaining([onRecord, loose]),
    )
    expect((await facets()).unfiled).toBe(unfiled.length)
  })

  it('narrows to who wrote a note, a member or the reader', async () => {
    const other = (
      await db
        .insert(user)
        .values({
          id: 'notes-filter-other',
          name: 'Priya Raman',
          email: 'priya-notes-filter@spaces.test',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!other) throw new Error('no user')
    const mine = await aNote('My note')
    const theirs = await aNote('Their note', { authorId: other.id })

    const byThem = await listed({ by: other.id })
    expect(byThem).toEqual([theirs])
    const byMe = await listed({ mine: true })
    expect(byMe).toContain(mine)
    expect(byMe).not.toContain(theirs)
    const counted = await facets()
    expect(counted.mine).toBe(byMe.length)
    expect(counted.by.find((m) => m.id === other.id)?.count).toBe(byThem.length)
  })

  it('narrows to who can see a note', async () => {
    const shared = await aNote('Shared note', { visibility: 'shared' })
    const own = await aNote('Private note', { visibility: 'private' })

    const workspace = await listed({ visible: ['workspace'] })
    expect(workspace).toContain(shared)
    expect(workspace).not.toContain(own)
    const onlyMe = await listed({ visible: ['private'] })
    expect(onlyMe).toContain(own)
    expect(onlyMe).not.toContain(shared)
    const counted = await facets()
    expect(counted.visible).toEqual({
      workspace: workspace.length,
      private: onlyMe.length,
    })
    // The tab counts follow the filters.
    const { counts } = await notesList({
      viewer,
      tab: 'all',
      filters: { ...NO_NOTES_FILTERS, visible: ['private'] },
    })
    expect(counts.all).toBe(onlyMe.length)
  })

  it('narrows to a note with pending action items or a file', async () => {
    const company = await anEntity('company', 'Flent')
    const writeUp = await aNote('Flent follow-up')
    const done = await aNote('Flent intro')
    const withFile = await aNote('Deck notes')
    const plain = await aNote('Plain note')
    const meeting = (
      await db
        .insert(interaction)
        .values({
          kind: 'meeting',
          subject: 'Flent',
          occurredAt: new Date('2026-10-15T09:00:00.000Z'),
          noteId: writeUp,
        })
        .returning({ id: interaction.id })
    ).at(0)
    if (!meeting) throw new Error('no meeting')
    await db.insert(suggestion).values([
      {
        entityId: company,
        kind: 'task',
        payload: { title: 'Send the deck', due: null, entity_id: company },
        refs: [`interaction:${meeting.id}`, `note:${writeUp}`],
        proposedByType: 'system',
      },
      // Already made a task of: no longer pending.
      {
        entityId: company,
        kind: 'task',
        status: 'accepted',
        decidedBy: FIXTURE_ACTOR.id,
        decidedAt: new Date(),
        payload: { title: 'Intro', due: null, entity_id: company },
        refs: [`interaction:${meeting.id}`, `note:${done}`],
        proposedByType: 'system',
      },
    ])
    const deck = await anEntity('document', 'Flent deck.pdf')
    await linked(withFile, deck, 'mentions')
    await linked(plain, company, 'mentions')

    const items = await listed({ has: ['items'] })
    expect(items).toEqual([writeUp])
    const files = await listed({ has: ['files'] })
    expect(files).toEqual([withFile])
    // The row's own mark agrees with the filter.
    const { rows } = await notesList({ viewer, tab: 'all' })
    expect(rows.find((r) => r.id === writeUp)?.pendingItems).toHaveLength(1)
    expect((await facets()).has).toEqual({
      items: items.length,
      files: files.length,
      // The fixture member has no person record.
      mentions: null,
    })
  })

  // Each test signs in as its own member: the file's rows outlive a test.
  it("narrows to a note that mentions the reader's own person record", async () => {
    const reader = { id: await aMember('mentions-reader') }
    // The sign-in email is matched ignoring case, against any of the emails.
    const me = await aPerson('Mentions Reader', [
      'reader@other.test',
      'Mentions-Reader@Spaces.TEST',
    ])
    const someone = await aPerson('Someone Else', ['someone@spaces.test'])
    const other = await aMember('mentions-other')
    const aboutMe = await aNote('About me', { authorId: reader.id })
    const aboutThem = await aNote('About them', { authorId: reader.id })
    const theirsShared = await aNote('Their shared mention', {
      authorId: other,
    })
    // Another member's private note that mentions me: never read here.
    const theirsPrivate = await aNote('Their private mention', {
      authorId: other,
      visibility: 'private',
    })
    await linked(aboutMe, me, 'mentions')
    await linked(aboutThem, someone, 'mentions')
    await linked(theirsShared, me, 'mentions')
    await linked(theirsPrivate, me, 'mentions')

    const mentions = await listed({ has: ['mentions'] }, '', reader)
    expect(mentions).toEqual(expect.arrayContaining([aboutMe, theirsShared]))
    expect(mentions).toHaveLength(2)
    expect((await facets({}, '', reader)).has.mentions).toBe(2)
    // The chip's count follows the other facets, as every chip's does.
    expect((await facets({ by: other }, '', reader)).has.mentions).toBe(1)
  })

  it('offers no `Mentions of me` to a reader with no person record, or two', async () => {
    const reader = { id: await aMember('mentions-alone') }
    const mentioned = await aNote('Mentions a stranger')
    await linked(
      mentioned,
      await aPerson('Stranger', ['stranger@spaces.test']),
      'mentions',
    )
    expect((await facets({}, '', reader)).has.mentions).toBeNull()
    // Arriving with it on reads no notes, not an error.
    expect(await listed({ has: ['mentions'] }, '', reader)).toEqual([])

    const one = await aPerson('Alone One', ['mentions-alone@spaces.test'])
    await linked(mentioned, one, 'mentions')
    expect((await facets({}, '', reader)).has.mentions).toBe(1)
    // A second live person with the email: which is the reader is a guess.
    await aPerson('Alone Two', ['MENTIONS-ALONE@spaces.test'])
    expect((await facets({}, '', reader)).has.mentions).toBeNull()
    expect(await listed({ has: ['mentions'] }, '', reader)).toEqual([])
  })

  it('counts only a live, unmerged person as the reader', async () => {
    const reader = { id: await aMember('mentions-merged') }
    const one = await aPerson('Merged One', ['mentions-merged@spaces.test'])
    const mentioned = await aNote('Mentions me')
    await linked(mentioned, one, 'mentions')
    // A duplicate merged into it, and an archived one, do not count.
    const merged = await aPerson('Merged Dup', ['mentions-merged@spaces.test'])
    await db
      .update(entity)
      .set({ mergedIntoId: one })
      .where(eq(entity.id, merged))
    const archived = await aPerson('Merged Old', [
      'mentions-merged@spaces.test',
    ])
    await db
      .update(entity)
      .set({ archivedAt: new Date() })
      .where(eq(entity.id, archived))
    expect((await facets({}, '', reader)).has.mentions).toBe(1)
    expect(await listed({ has: ['mentions'] }, '', reader)).toEqual([mentioned])
  })

  it('counts each chip with every other facet on and its own off', async () => {
    await aNote('Shared one', { visibility: 'shared' })
    await aNote('Private one', { visibility: 'private' })
    const counted = await facets({ visible: ['private'] })
    // `Workspace` says what the list shows once it is pressed instead.
    expect(counted.visible.workspace).toBe(
      (await listed({ visible: ['workspace'] })).length,
    )
    expect(counted.shown).toBe((await listed({ visible: ['private'] })).length)
    expect(counted.total).toBe((await listed({})).length)
  })
})

describe('the Notes search', () => {
  it('finds a note by a word in its text or its title, as it is typed', async () => {
    const gimbal = await aNote('Reference call', {
      body: 'The gimbal assembly fails at altitude; they ship a fix in Q3.',
    })
    const titled = await aNote('Gimbal supply chain')
    const other = await aNote('Pipeline hygiene', { body: 'Nothing here.' })

    const hits = await listed({}, 'gimbal')
    expect(hits).toEqual(expect.arrayContaining([gimbal, titled]))
    expect(hits).not.toContain(other)
    // A word still being typed finds it, and every word must be there.
    expect(await listed({}, 'gimb')).toEqual(
      expect.arrayContaining([gimbal, titled]),
    )
    expect(await listed({}, 'gimbal altitude')).toEqual([gimbal])
    // Punctuation is read as a space, never as query syntax.
    expect(await listed({}, "gimbal's & (altitude")).toEqual([gimbal])
    expect(await listed({}, '!!')).toEqual(expect.arrayContaining([other]))
  })
})
