import { and, eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type * as Start from '@tanstack/react-start'
import { db } from '@spaces/db'
import { Effect } from 'effect'
import {
  document,
  emailVisibility,
  entity,
  interaction,
  interactionDocument,
  interactionEntity,
  link,
  note,
} from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { documentDetailsProgram } from '#/lib/documents/details'

/**
 * Filing a synced email on a record, through the server fn's own handler: a
 * member's filing must never open another member's private mail. The owner's
 * override on a record ("my emails with it are open to the workspace") opens
 * every email edged to it, so the edge is the owner's to add there.
 * - Start's `createServerFn` is stood in by one that runs the validator and
 *   then the real handler; the session lookup answers the current caller.
 * - What a member can read is asked of the real `getNote` handler, the
 *   `canRead` + `noteWidenedSql` path; an attachment, of the file viewer's
 *   details, gated by `canReadDocumentSql`.
 */

type Caller = { id: string; role: string }
const session = vi.hoisted((): { current: Caller | null } => ({
  current: null,
}))

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof Start>()
  type Validator = Parameters<typeof Start.execValidator>[0]
  type Handler = (ctx: { data: unknown }) => Promise<unknown>
  const builder = (validator: Validator | null) => ({
    middleware: () => builder(validator),
    validator: (next: Validator) => builder(next),
    inputValidator: (next: Validator) => builder(next),
    handler:
      (fn: Handler) =>
      async (opts: { data?: unknown } = {}) =>
        fn({
          data:
            validator === null
              ? opts.data
              : await actual.execValidator(validator, opts.data),
        }),
  })
  return { ...actual, createServerFn: () => builder(null) }
})

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => new Request('http://localhost/'),
}))

vi.mock('#/lib/auth', () => ({
  auth: {
    api: {
      getSession: async () =>
        session.current ? { user: session.current } : null,
    },
  },
}))

const { fileInteractionOnEntity } = await import('./interactions')
const { getNote } = await import('./notes')

const OWNER = {
  id: 'filing-owner',
  name: 'Odile Marchetti',
  email: 'odile@spaces.test',
  emailVerified: true,
}
const MEMBER = {
  id: 'filing-member',
  name: 'Bram Okafor',
  email: 'bram@spaces.test',
  emailVerified: true,
}
type Who = typeof OWNER | typeof MEMBER

beforeAll(async () => {
  await db.insert(user).values([OWNER, MEMBER])
})

const as = (who: Who) => {
  session.current = { id: who.id, role: 'member' }
}

async function aRecord(
  kind: 'company' | 'deal' | 'person',
  name: string,
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no record')
  return row.id
}

/** The owner's override: their emails with `entityId` open to the workspace. */
async function openTo(entityId: string, ownerId: string) {
  await db.insert(emailVisibility).values({ entityId, userId: ownerId })
}

/** A synced email from `author`'s mailbox (the owner's by default), on no record yet. */
async function anEmail(visibility: 'private' | 'shared', author: Who = OWNER) {
  const body = (
    await db
      .insert(entity)
      .values({ kind: 'note', canonicalName: 'Re: the bridge round' })
      .returning({ id: entity.id })
  ).at(0)
  if (!body) throw new Error('no body')
  await db.insert(note).values({
    entityId: body.id,
    title: 'Re: the bridge round',
    bodyMd: 'The bridge closes at a lower cap.',
    authorId: author.id,
    visibility,
  })
  const row = (
    await db
      .insert(interaction)
      .values({
        kind: 'email',
        subject: 'Re: the bridge round',
        noteId: body.id,
        occurredAt: new Date('2026-11-02T09:00:00Z'),
      })
      .returning({ id: interaction.id })
  ).at(0)
  if (!row) throw new Error('no interaction')
  return { id: row.id, noteId: body.id }
}

/** Whether `who` can open the body, through the real `getNote` handler. */
async function canOpen(who: Who, noteId: string): Promise<boolean> {
  as(who)
  return (await getNote({ data: { id: noteId } })) !== null
}

/**
 * A private attachment of `interactionId` authored by `author`: the stored
 * twin a second mailbox's identical bytes join keeps its first author.
 */
async function anAttachment(interactionId: string, author: Who) {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'document', canonicalName: 'Cap table.xlsx' })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no document')
  await db.insert(document).values({
    entityId: row.id,
    filename: 'Cap table.xlsx',
    authorId: author.id,
    visibility: 'private',
  })
  await db.insert(interactionDocument).values({
    interactionId,
    documentId: row.id,
    role: 'attachment',
  })
  return row.id
}

/** Whether `who` can open the document, through the file viewer's details. */
async function canOpenDocument(who: Who, documentId: string) {
  return (
    (await Effect.runPromise(documentDetailsProgram(who, documentId))) !== null
  )
}

/** The filing as the row's menu runs it; a refusal reads as its sentence. */
async function file(
  who: Who,
  interactionId: string,
  entityId: string,
): Promise<{ filed: boolean } | { refused: string }> {
  as(who)
  try {
    return await fileInteractionOnEntity({ data: { interactionId, entityId } })
  } catch (failure) {
    return { refused: failure instanceof Error ? failure.message : 'unknown' }
  }
}

async function edgeExists(interactionId: string, entityId: string) {
  const rows = await db
    .select({ id: interactionEntity.entityId })
    .from(interactionEntity)
    .where(
      and(
        eq(interactionEntity.interactionId, interactionId),
        eq(interactionEntity.entityId, entityId),
      ),
    )
  return rows.length > 0
}

const REFUSAL =
  'Only Odile Marchetti can file this email there: it would open it to the workspace'

describe('filing a synced email on a record', () => {
  it('refuses a member filing the owner’s private email on a record the owner opened', async () => {
    const r = await aRecord('company', 'Halden Robotics')
    await openTo(r, OWNER.id)
    const e = await anEmail('private')
    expect(await canOpen(MEMBER, e.noteId)).toBe(false)

    expect(await file(MEMBER, e.id, r)).toEqual({ refused: REFUSAL })

    expect(await edgeExists(e.id, r)).toBe(false)
    expect(await canOpen(MEMBER, e.noteId)).toBe(false)
  })

  it('lets the owner file it there, which opens it as the override says', async () => {
    const r = await aRecord('company', 'Tessel Bio')
    await openTo(r, OWNER.id)
    const e = await anEmail('private')

    expect(await file(OWNER, e.id, r)).toEqual({ filed: true })

    expect(await edgeExists(e.id, r)).toBe(true)
    expect(await canOpen(MEMBER, e.noteId)).toBe(true)
  })

  it('lets a member file it on a record with no override, which opens nothing', async () => {
    const s = await aRecord('company', 'Quarry Labs')
    const e = await anEmail('private')

    expect(await file(MEMBER, e.id, s)).toEqual({ filed: true })

    expect(await edgeExists(e.id, s)).toBe(true)
    expect(await canOpen(MEMBER, e.noteId)).toBe(false)
  })

  it('refuses a member filing it on a company the owner opened through a deal', async () => {
    const r = await aRecord('company', 'Marlow Freight')
    const d = await aRecord('deal', 'Marlow Freight — Seed')
    await db.insert(link).values({
      fromEntityId: d,
      toEntityId: r,
      relation: 'references',
      attrSlug: 'company',
    })
    await openTo(d, OWNER.id)
    const e = await anEmail('private')

    expect(await file(MEMBER, e.id, r)).toEqual({ refused: REFUSAL })

    expect(await edgeExists(e.id, r)).toBe(false)
    expect(await canOpen(MEMBER, e.noteId)).toBe(false)
  })

  it('refuses a member filing it on a person the owner opened through a deal', async () => {
    const p = await aRecord('person', 'Ines Varga')
    const d = await aRecord('deal', 'Varga Analytics — Seed')
    await db.insert(link).values({
      fromEntityId: d,
      toEntityId: p,
      relation: 'references',
      attrSlug: 'people',
    })
    await openTo(d, OWNER.id)
    const e = await anEmail('private')

    expect(await file(MEMBER, e.id, p)).toEqual({ refused: REFUSAL })

    expect(await edgeExists(e.id, p)).toBe(false)
    expect(await canOpen(MEMBER, e.noteId)).toBe(false)
  })

  it('lets a member file it where only the member’s own override sits, which opens nothing', async () => {
    const s = await aRecord('company', 'Juniper Grid')
    await openTo(s, MEMBER.id)
    const e = await anEmail('private')

    expect(await file(MEMBER, e.id, s)).toEqual({ filed: true })

    expect(await canOpen(MEMBER, e.noteId)).toBe(false)
  })

  it('refuses a member filing their own email whose attachment is the owner’s private file', async () => {
    const r = await aRecord('company', 'Saltmarsh Energy')
    await openTo(r, OWNER.id)
    const mine = await anEmail('private', MEMBER)
    const x = await anAttachment(mine.id, OWNER)
    expect(await canOpenDocument(MEMBER, x)).toBe(false)

    expect(await file(MEMBER, mine.id, r)).toEqual({ refused: REFUSAL })

    expect(await edgeExists(mine.id, r)).toBe(false)
    expect(await canOpenDocument(MEMBER, x)).toBe(false)
  })

  it('lets the owner file an email carrying their own private attachment', async () => {
    const r = await aRecord('company', 'Kestrel Mills')
    await openTo(r, OWNER.id)
    const e = await anEmail('private')
    const x = await anAttachment(e.id, OWNER)

    expect(await file(OWNER, e.id, r)).toEqual({ filed: true })

    expect(await canOpenDocument(MEMBER, x)).toBe(true)
  })

  it('never lets a member’s own filing change what that member can read', async () => {
    const r = await aRecord('company', 'Orrery Systems')
    const s = await aRecord('company', 'Pellucid Health')
    await openTo(r, OWNER.id)
    const cases = [OWNER, MEMBER].flatMap((caller) =>
      [
        { target: r, opened: true },
        { target: s, opened: false },
      ].flatMap((to) =>
        (['private', 'shared'] as const).map((body) => ({
          caller,
          ...to,
          body,
        })),
      ),
    )
    expect(cases).toHaveLength(8)
    for (const c of cases) {
      const e = await anEmail(c.body)
      const before = await canOpen(MEMBER, e.noteId)
      await file(c.caller, e.id, c.target)
      const after = await canOpen(MEMBER, e.noteId)
      const label = `${c.caller.name} → ${c.opened ? 'opened' : 'plain'} record, ${c.body} body`
      expect(after, label).toBe(
        c.body === 'shared' || (c.caller === OWNER && c.opened),
      )
      if (c.caller === MEMBER) expect(after, label).toBe(before)
    }
  })
})
