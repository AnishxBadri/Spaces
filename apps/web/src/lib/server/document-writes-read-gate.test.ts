import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Start from '@tanstack/react-start'
import { and, eq, or } from 'drizzle-orm'
import { db } from '@spaces/db'
import { user } from '@spaces/db/schema/auth'
import {
  document,
  emailGrant,
  entity,
  interaction,
  interactionDocument,
  link,
} from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { canRead } from '@spaces/core/read-policy'
import { enqueued } from '#/test/queue-stub'

/**
 * The filing writes on one document, through each server fn's own handler:
 * a member cannot file, unfile, re-kind or re-extract another member's
 * private document. The refusal is the one an unknown document gets, word
 * for word, and nothing about the document changes; a document opened to
 * them by its owner proceeds.
 * - Start's `createServerFn` is stood in by one that runs the real handler
 *   behind its validator; the session lookup answers the current caller.
 * - The queue is the stub, so a requeued extraction is only recorded.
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
  type Validate = (v: unknown) => unknown
  type Builder = {
    middleware: () => Builder
    validator: (v: Validate) => Builder
    inputValidator: (v: Validate) => Builder
    handler: (fn: Handler) => (opts?: { data?: unknown }) => Promise<unknown>
  }
  const builder = (validate: Validate | null): Builder => ({
    middleware: () => builder(validate),
    validator: (next) => builder(next),
    inputValidator: (next) => builder(next),
    handler:
      (fn) =>
      async (opts = {}) =>
        fn({ data: validate === null ? opts.data : validate(opts.data) }),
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

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

const { fileDocument, unfileDocument, setDocumentKind, reExtractDocument } =
  await import('./documents')

const A = {
  id: 'refile-owner',
  name: 'Saoirse Lindqvist',
  email: 'saoirse@spaces.test',
  emailVerified: true,
}
const B = {
  id: 'refile-other',
  name: 'Kofi Brandauer',
  email: 'kofi@spaces.test',
  emailVerified: true,
}
type Who = typeof A | typeof B
const as = (who: Who) => {
  session.current = { id: who.id, role: 'member' }
}

const tag = () => randomUUID().slice(0, 8)

async function anEntity(kind: 'company' | 'document', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned no row')
  return row.id
}

let companyId = ''

/**
 * A's document, filed on the company, kind `other`, its text extracted and
 * its bytes held — so filing keeps no copy from a mailbox.
 */
async function aDocument(visibility: 'private' | 'shared'): Promise<string> {
  const filename = `term-sheet-${tag()}.pdf`
  const id = await anEntity('document', filename)
  await db.insert(document).values({
    entityId: id,
    filename,
    mime: 'application/pdf',
    kind: 'other',
    blobSha: `sha-${tag()}`,
    extractionStatus: 'done',
    extractedText: 'Liquidation preference 1x non-participating.',
    visibility,
    authorId: A.id,
    uploadedBy: A.id,
  })
  await db.insert(link).values({
    fromEntityId: id,
    toEntityId: companyId,
    relation: 'tagged_in',
  })
  return id
}

/** Make `documentId` an attachment of a synced email its owner opened to B. */
async function openToB(documentId: string) {
  const mail = (
    await db
      .insert(interaction)
      .values({ kind: 'email', occurredAt: new Date() })
      .returning({ id: interaction.id })
  ).at(0)
  if (!mail) throw new Error('interaction insert returned no row')
  await db.insert(interactionDocument).values({
    interactionId: mail.id,
    documentId,
    role: 'attachment',
  })
  await db
    .insert(emailGrant)
    .values({ interactionId: mail.id, userId: B.id, grantedBy: A.id })
}

/** Everything a filing write could change about one document. */
async function stateOf(documentId: string) {
  const row = (
    await db
      .select({
        kind: document.kind,
        status: document.extractionStatus,
        text: document.extractedText,
      })
      .from(document)
      .where(eq(document.entityId, documentId))
  ).at(0)
  const links = await db
    .select({ to: link.toEntityId, relation: link.relation })
    .from(link)
    .where(eq(link.fromEntityId, documentId))
  const activities = await db
    .select({ verb: activity.verb })
    .from(activity)
    .where(
      or(
        eq(activity.objectEntityId, documentId),
        eq(activity.subjectEntityId, documentId),
      ),
    )
  return {
    row,
    links: links.map((l) => `${l.relation}:${l.to}`).sort(),
    activities: activities.map((a) => a.verb).sort(),
    enqueued: enqueued.filter((e) => e.data.documentId === documentId).length,
  }
}

/** One write: how to call it, and the change it makes when it proceeds. */
type Write = {
  name: string
  call: (documentId: string) => Promise<unknown>
  changed: (documentId: string) => Promise<boolean>
}

let otherCompanyId = ''

const WRITES: ReadonlyArray<Write> = [
  {
    name: 'fileDocument',
    call: (documentId) =>
      fileDocument({
        data: {
          documentId,
          target: { kind: 'record', entityId: otherCompanyId },
        },
      }),
    changed: async (documentId) =>
      (
        await db
          .select({ id: link.id })
          .from(link)
          .where(
            and(
              eq(link.fromEntityId, documentId),
              eq(link.toEntityId, otherCompanyId),
            ),
          )
      ).length === 1,
  },
  {
    name: 'unfileDocument',
    call: (documentId) =>
      unfileDocument({
        data: { documentId, target: { kind: 'record', entityId: companyId } },
      }),
    changed: async (documentId) =>
      (
        await db
          .select({ id: link.id })
          .from(link)
          .where(
            and(
              eq(link.fromEntityId, documentId),
              eq(link.toEntityId, companyId),
            ),
          )
      ).length === 0,
  },
  {
    name: 'setDocumentKind',
    call: (documentId) =>
      setDocumentKind({ data: { documentId, kind: 'legal' } }),
    changed: async (documentId) =>
      (await stateOf(documentId)).row?.kind === 'legal',
  },
  {
    name: 'reExtractDocument',
    call: (documentId) => reExtractDocument({ data: { documentId } }),
    changed: async (documentId) => {
      const s = await stateOf(documentId)
      return s.row?.status === 'pending' && s.enqueued === 1
    },
  },
]

/** The error message a call rejects with, or `'proceeded'`. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
    return 'proceeded'
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure)
  }
}

beforeAll(async () => {
  await db.insert(user).values([A, B]).onConflictDoNothing()
  companyId = await anEntity('company', `Brightwater Analytics ${tag()}`)
  otherCompanyId = await anEntity('company', `Kestrel Freight ${tag()}`)
})

beforeEach(() => {
  enqueued.length = 0
})

describe('the filing writes take only a document the caller can read', () => {
  for (const write of WRITES) {
    describe(write.name, () => {
      it("refuses another member's private document as it refuses an unknown one, and changes nothing, however often it is asked", async () => {
        const x = await aDocument('private')
        const before = await stateOf(x)
        as(B)
        const unknown = await outcome(() => write.call(randomUUID()))
        expect(unknown).not.toBe('proceeded')
        expect(await outcome(() => write.call(x))).toBe(unknown)
        expect(await stateOf(x)).toEqual(before)
        expect(await outcome(() => write.call(x))).toBe(unknown)
        expect(await stateOf(x)).toEqual(before)
        expect(enqueued).toEqual([])
      })

      it('lets the owner make it on their own private document', async () => {
        const x = await aDocument('private')
        as(A)
        expect(await outcome(() => write.call(x))).toBe('proceeded')
        expect(await write.changed(x)).toBe(true)
      })

      it('lets another member make it on a shared document', async () => {
        const y = await aDocument('shared')
        as(B)
        expect(await outcome(() => write.call(y))).toBe('proceeded')
        expect(await write.changed(y)).toBe(true)
      })

      it('lets another member make it once the owner opens the attachment to them', async () => {
        const x = await aDocument('private')
        await openToB(x)
        as(B)
        expect(await outcome(() => write.call(x))).toBe('proceeded')
        expect(await write.changed(x)).toBe(true)
      })
    })
  }

  it('proceeds exactly when canRead says the caller can read the document', async () => {
    const rows: Array<{ row: string; proceeded: boolean; readable: boolean }> =
      []
    for (const write of WRITES)
      for (const caller of [A, B])
        for (const visibility of ['private', 'shared'] as const) {
          const id = await aDocument(visibility)
          const before = await stateOf(id)
          as(caller)
          const proceeded =
            (await outcome(() => write.call(id))) === 'proceeded'
          rows.push({
            row: `${write.name} ${caller.id} ${visibility}`,
            proceeded,
            readable: canRead(caller, { visibility, authorId: A.id }),
          })
          if (proceeded) expect(await write.changed(id)).toBe(true)
          else expect(await stateOf(id)).toEqual(before)
        }
    expect(rows.map((r) => [r.row, r.proceeded])).toEqual(
      rows.map((r) => [r.row, r.readable]),
    )
  })
})
