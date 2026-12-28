import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type * as Start from '@tanstack/react-start'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import {
  document,
  emailGrant,
  entity,
  interaction,
  interactionDocument,
  note,
} from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { canRead } from '@spaces/core/read-policy'
import { birthDocumentProgram } from '@spaces/core/writes/documents/birth'
import { webEnqueue } from '#/lib/enqueue-live'
import { createNoteProgram } from '#/lib/notes/create'
import { deleteDocumentProgram } from '#/lib/documents/delete'

/**
 * Today's feed, through the server fn's own handler: a member never sees a
 * note or a file they cannot read — not its id, not its title, not its
 * filename — and the feed still fills to fifteen readable rows.
 * - Start's `createServerFn` is stood in by one that runs the real handler;
 *   the session lookup answers the current caller.
 * - The notes and files are born through their real writers, so the
 *   activity rows are the ones production writes.
 */

const session = vi.hoisted(() => {
  const held: { current: { id: string; role: string } | null } = {
    current: null,
  }
  return held
})

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof Start>()
  type Handler = (ctx: { data: unknown }) => Promise<unknown>
  const builder = () => ({
    middleware: () => builder(),
    validator: () => builder(),
    inputValidator: () => builder(),
    handler:
      (fn: Handler) =>
      async (opts: { data?: unknown } = {}) =>
        fn({ data: opts.data }),
  })
  return { ...actual, createServerFn: () => builder() }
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

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const { getWorkspaceActivity } = await import('./timeline')
const { setNoteVisibility } = await import('./notes')

const A = {
  id: 'feed-author',
  name: 'Ilse Varga',
  email: 'ilse@spaces.test',
  emailVerified: true,
}
const B = {
  id: 'feed-reader',
  name: 'Tomas Ekwueme',
  email: 'tomas@spaces.test',
  emailVerified: true,
}
type Who = typeof A | typeof B

const as = (who: Who) => {
  session.current = { id: who.id, role: 'member' }
}

async function feedFor(who: Who) {
  as(who)
  return getWorkspaceActivity()
}

const tag = () => randomUUID().slice(0, 8)

async function aCompany(): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: `Halden Works ${tag()}` })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('company insert returned no row')
  return row.id
}

async function aNote(
  who: Who,
  title: string,
  visibility: 'shared' | 'private',
): Promise<string> {
  const { id } = await Effect.runPromise(
    createNoteProgram(who.id, {
      about: null,
      noteKind: 'note',
      title,
      visibility,
    }),
  )
  return id
}

async function aFile(
  who: Who,
  filename: string,
  visibility: 'shared' | 'private',
  companyId: string,
): Promise<string> {
  const { id } = await Effect.runPromise(
    birthDocumentProgram({
      blobSha: null,
      filename,
      url: `https://example.com/${tag()}`,
      mime: 'text/html',
      sizeBytes: null,
      kind: 'other',
      sourceClass: 'manual',
      sourceRef: null,
      provenance: {},
      fileAgainst: [{ kind: 'record', entityId: companyId }],
      actor: { userId: who.id },
      privacy: { visibility, authorId: who.id },
    }).pipe(Effect.provide(webEnqueue)),
  )
  return id
}

beforeAll(async () => {
  await db.insert(user).values([A, B]).onConflictDoNothing()
})

describe('getWorkspaceActivity', () => {
  it("leaves a member's private unfiled note out of another member's feed", async () => {
    const title = `Private thesis ${tag()}`
    const id = await aNote(A, title, 'private')

    const forB = await feedFor(B)
    expect(forB.some((r) => r.subjectId === id)).toBe(false)
    expect(JSON.stringify(forB)).not.toContain(title)

    const forA = await feedFor(A)
    expect(
      forA.some((r) => r.subjectId === id && r.subjectName === title),
    ).toBe(true)
  })

  it('shows the note to the other member once its author shares it', async () => {
    const title = `Shared later ${tag()}`
    const id = await aNote(A, title, 'private')
    expect((await feedFor(B)).some((r) => r.subjectId === id)).toBe(false)

    as(A)
    await setNoteVisibility({ data: { id, visibility: 'shared' } })

    const forB = await feedFor(B)
    expect(
      forB.some((r) => r.subjectId === id && r.subjectName === title),
    ).toBe(true)
  })

  it("leaves a private file's name out even when it is filed on a record", async () => {
    const companyId = await aCompany()
    const filename = `side-letter-${tag()}.pdf`
    const id = await aFile(A, filename, 'private', companyId)

    const forB = await feedFor(B)
    expect(JSON.stringify(forB)).not.toContain(filename)
    expect(JSON.stringify(forB)).not.toContain(id)

    const forA = await feedFor(A)
    expect(
      forA.some(
        (r) =>
          r.verb === 'document.filed' &&
          r.subjectId === companyId &&
          r.objectName === filename,
      ),
    ).toBe(true)
  })

  it('shows a shared note and a shared file to both members', async () => {
    const companyId = await aCompany()
    const title = `Open memo ${tag()}`
    const filename = `deck-${tag()}.pdf`
    const noteId = await aNote(A, title, 'shared')
    await aFile(A, filename, 'shared', companyId)

    for (const who of [A, B]) {
      const rows = await feedFor(who)
      expect(rows.some((r) => r.subjectId === noteId)).toBe(true)
      expect(
        rows.some(
          (r) => r.subjectId === companyId && r.objectName === filename,
        ),
      ).toBe(true)
    }
  })

  it('shows a private email attachment to the member its owner opened it to', async () => {
    const companyId = await aCompany()
    const filename = `term-sheet-${tag()}.pdf`
    const docId = await aFile(A, filename, 'private', companyId)
    expect(JSON.stringify(await feedFor(B))).not.toContain(filename)

    const mail = (
      await db
        .insert(interaction)
        .values({ kind: 'email', occurredAt: new Date() })
        .returning({ id: interaction.id })
    ).at(0)
    if (!mail) throw new Error('interaction insert returned no row')
    await db.insert(interactionDocument).values({
      interactionId: mail.id,
      documentId: docId,
      role: 'attachment',
    })
    await db
      .insert(emailGrant)
      .values({ interactionId: mail.id, userId: B.id, grantedBy: A.id })

    expect(
      (await feedFor(B)).some(
        (r) => r.subjectId === companyId && r.objectName === filename,
      ),
    ).toBe(true)
  })

  it('names a deleted file only to the member who deleted it', async () => {
    // The line names no file to check, so the name is the deleter's alone;
    // the line itself stays for everyone who reads the record.
    const companyId = await aCompany()
    const filename = `cap-table-${tag()}.xlsx`
    const id = await aFile(A, filename, 'private', companyId)
    await Effect.runPromise(deleteDocumentProgram(A.id, id))

    const forB = await feedFor(B)
    expect(JSON.stringify(forB)).not.toContain(filename)
    expect(
      forB.some(
        (r) =>
          r.verb === 'document.deleted' &&
          r.subjectId === companyId &&
          r.objectName === null,
      ),
    ).toBe(true)

    const forA = await feedFor(A)
    expect(
      forA.some(
        (r) => r.verb === 'document.deleted' && r.objectName === filename,
      ),
    ).toBe(true)
  })

  it('fills to fifteen readable rows when newer rows are private', async () => {
    const readable: Array<string> = []
    for (let i = 0; i < 15; i++)
      readable.push(await aNote(B, `Readable ${i} ${tag()}`, 'shared'))
    for (let i = 0; i < 16; i++)
      await aNote(A, `Hidden ${i} ${tag()}`, 'private')

    const forB = await feedFor(B)
    expect(forB).toHaveLength(15)
    expect(new Set(forB.map((r) => r.subjectId))).toEqual(new Set(readable))
  })
})

/** mulberry32: a seeded stream, so a failing mix replays from its seed. */
function prng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Shape = {
  thing: 'note' | 'document' | 'record'
  visibility: 'shared' | 'private'
  author: Who
}

/**
 * One activity row per shape, written directly with an explicit `at` past
 * every earlier row so the mix is the newest in the table. A note row is the
 * note as subject; a document row is the file as object on a company, its
 * filename in `meta`, the shape `document.filed` writes.
 */
async function writeMix(
  shapes: Array<Shape>,
  base: number,
): Promise<Array<{ marker: string; hidden: boolean }>> {
  const out: Array<{ marker: string; hidden: boolean }> = []
  for (const [i, s] of shapes.entries()) {
    const marker = `mark-${tag()}-${i}`
    const at = new Date(base + i * 1000)
    const ent = (
      await db
        .insert(entity)
        .values({
          kind: s.thing === 'record' ? 'company' : s.thing,
          canonicalName: marker,
        })
        .returning({ id: entity.id })
    ).at(0)
    if (!ent) throw new Error('entity insert returned no row')
    if (s.thing === 'note') {
      await db.insert(note).values({
        entityId: ent.id,
        authorId: s.author.id,
        title: marker,
        visibility: s.visibility,
      })
      await db.insert(activity).values({
        actorId: s.author.id,
        verb: 'note.created',
        subjectEntityId: ent.id,
        at,
      })
    } else if (s.thing === 'document') {
      await db.insert(document).values({
        entityId: ent.id,
        filename: marker,
        visibility: s.visibility,
        authorId: s.author.id,
      })
      const companyId = await aCompany()
      await db.insert(activity).values({
        actorId: s.author.id,
        verb: 'document.filed',
        subjectEntityId: companyId,
        objectEntityId: ent.id,
        meta: { filename: marker },
        at,
      })
    } else {
      await db.insert(activity).values({
        actorId: s.author.id,
        verb: 'company.created',
        subjectEntityId: ent.id,
        at,
      })
    }
    out.push({
      marker,
      hidden:
        s.thing !== 'record' &&
        !canRead(
          { id: B.id },
          { visibility: s.visibility, authorId: s.author.id },
        ),
    })
  }
  return out
}

describe('getWorkspaceActivity over a generated mix', () => {
  it('never shows B a private-of-A marker and keeps every readable row of the newest fifteen', async () => {
    const things = ['note', 'document', 'record'] as const
    const visibilities = ['shared', 'private'] as const
    // Past every row the real writers stamped with now().
    let base = Date.now() + 24 * 3600 * 1000
    for (const seed of [1, 7, 42, 1009]) {
      const next = prng(seed)
      const pick = <T>(xs: ReadonlyArray<T>): T => {
        const x = xs.at(Math.floor(next() * xs.length))
        if (x === undefined) throw new Error('empty choice')
        return x
      }
      const n = 20 + Math.floor(next() * 21)
      const shapes = Array.from({ length: n }, (): Shape => ({
        thing: pick(things),
        visibility: pick(visibilities),
        author: pick([A, B]),
      }))
      const mix = await writeMix(shapes, base)
      base += n * 1000 + 3600 * 1000

      const forB = await feedFor(B)
      const text = JSON.stringify(forB)
      for (const m of mix.filter((x) => x.hidden))
        expect(text, `seed ${seed}`).not.toContain(m.marker)

      // The reference: newest first, readable only, fifteen of them.
      const expected = mix
        .filter((x) => !x.hidden)
        .reverse()
        .slice(0, 15)
        .map((x) => x.marker)
      const shown = forB.map((r) =>
        r.verb === 'document.filed' ? r.objectName : r.subjectName,
      )
      if (expected.length === 15)
        expect(shown, `seed ${seed}`).toEqual(expected)
      else
        expect(shown.slice(0, expected.length), `seed ${seed}`).toEqual(
          expected,
        )
    }
  })
})
