import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type * as Start from '@tanstack/react-start'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import { entity } from '@spaces/db/schema'
import { canRead } from '@spaces/core/read-policy'
import { birthDocumentProgram } from '@spaces/core/writes/documents/birth'
import { webEnqueue } from '#/lib/enqueue-live'
import { createNoteProgram } from '#/lib/notes/create'

/**
 * A note's "filed against" rail names only what its reader may read: a
 * member who files a note against someone else's private note or file sees
 * neither its id nor its title there.
 * - Start's `createServerFn` is stood in by one that runs the real handler;
 *   the session lookup answers the current caller.
 * - The filing edge is made through the real `createNote` server fn, with
 *   a client-claimed kind, as a caller of the endpoint would make it.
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

const { createNote, getNote, setNoteVisibility } = await import('./notes')

const A = {
  id: 'filed-author',
  name: 'Maren Okafor',
  email: 'maren@spaces.test',
  emailVerified: true,
}
const B = {
  id: 'filed-reader',
  name: 'Jory Lindqvist',
  email: 'jory@spaces.test',
  emailVerified: true,
}
type Who = typeof A | typeof B

const as = (who: Who) => {
  session.current = { id: who.id, role: 'member' }
}

const tag = () => randomUUID().slice(0, 8)

async function aCompany(): Promise<{ id: string; name: string }> {
  const name = `Brenmoor Tools ${tag()}`
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('company insert returned no row')
  return { id: row.id, name }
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

/**
 * `who` starts a memo about `targetId` through the endpoint, claiming
 * `kind`. A memo opens on no starter mention, so the filing is its only edge
 * and the serialized note shows only what the filed rail let through.
 */
async function fileAgainst(
  who: Who,
  targetId: string,
  kind = 'company',
): Promise<string> {
  as(who)
  const { id } = await createNote({
    data: { about: { entityId: targetId, label: 'x', kind }, noteKind: 'memo' },
  })
  return id
}

async function read(who: Who, noteId: string) {
  as(who)
  const opened = await getNote({ data: { id: noteId } })
  if (opened === null) throw new Error(`${who.id} could not open ${noteId}`)
  return opened
}

beforeAll(async () => {
  await db.insert(user).values([A, B]).onConflictDoNothing()
})

describe('getNote filedAgainst', () => {
  it("never names another member's private note", async () => {
    const title = `Private thesis ${tag()}`
    const p = await aNote(A, title, 'private')

    const mine = await fileAgainst(B, p)
    const opened = await read(B, mine)

    expect(opened.filedAgainst.some((r) => r.id === p)).toBe(false)
    expect(JSON.stringify(opened)).not.toContain(title)
  })

  it("never names another member's private file", async () => {
    const company = await aCompany()
    const filename = `side-letter-${tag()}.pdf`
    const doc = await aFile(A, filename, 'private', company.id)

    const mine = await fileAgainst(B, doc)
    const opened = await read(B, mine)

    expect(opened.filedAgainst.some((r) => r.id === doc)).toBe(false)
    expect(JSON.stringify(opened)).not.toContain(filename)
  })

  it("lists the author's own private note to its author", async () => {
    const title = `Own thesis ${tag()}`
    const p = await aNote(A, title, 'private')

    const mine = await fileAgainst(A, p)
    const opened = await read(A, mine)

    expect(opened.filedAgainst).toContainEqual(
      expect.objectContaining({ id: p, name: title }),
    )
  })

  it('lists a company and a shared note for both members', async () => {
    const company = await aCompany()
    const title = `Shared memo ${tag()}`
    const shared = await aNote(A, title, 'shared')

    for (const who of [A, B]) {
      const onCompany = await fileAgainst(who, company.id)
      const onShared = await fileAgainst(who, shared)
      for (const viewer of [A, B]) {
        expect((await read(viewer, onCompany)).filedAgainst).toContainEqual(
          expect.objectContaining({ id: company.id, name: company.name }),
        )
        expect((await read(viewer, onShared)).filedAgainst).toContainEqual(
          expect.objectContaining({ id: shared, name: title }),
        )
      }
    }
  })

  it('lists the note once its author shares it', async () => {
    const title = `Shared later ${tag()}`
    const p = await aNote(A, title, 'private')
    const mine = await fileAgainst(B, p)
    expect((await read(B, mine)).filedAgainst.some((r) => r.id === p)).toBe(
      false,
    )

    as(A)
    await setNoteVisibility({ data: { id: p, visibility: 'shared' } })

    expect((await read(B, mine)).filedAgainst).toContainEqual(
      expect.objectContaining({ id: p, name: title }),
    )
  })

  it('lists a target exactly when canRead lets the viewer read it', async () => {
    const company = await aCompany()
    // Each target carries the row the pure policy reads; a record has none.
    const targets: Array<{
      id: string
      name: string
      row: { visibility: string; authorId: string } | null
    }> = []
    for (const visibility of ['private', 'shared'] as const) {
      const noteTitle = `Grid note ${visibility} ${tag()}`
      targets.push({
        id: await aNote(A, noteTitle, visibility),
        name: noteTitle,
        row: { visibility, authorId: A.id },
      })
      const filename = `grid-${visibility}-${tag()}.pdf`
      targets.push({
        id: await aFile(A, filename, visibility, company.id),
        name: filename,
        row: { visibility, authorId: A.id },
      })
    }
    targets.push({ id: company.id, name: company.name, row: null })

    for (const target of targets) {
      for (const viewer of [A, B]) {
        const mine = await fileAgainst(viewer, target.id)
        const opened = await read(viewer, mine)
        const expected = target.row === null || canRead(viewer, target.row)
        const listed = opened.filedAgainst.some((r) => r.id === target.id)
        expect({ target: target.name, viewer: viewer.id, listed }).toEqual({
          target: target.name,
          viewer: viewer.id,
          listed: expected,
        })
        if (!expected) expect(JSON.stringify(opened)).not.toContain(target.name)
      }
    }
  })
})
