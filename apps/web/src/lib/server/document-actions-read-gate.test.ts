import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Start from '@tanstack/react-start'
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
import { canRead } from '@spaces/core/read-policy'
import { enqueued } from '#/test/queue-stub'

/**
 * The model-backed document actions, through each server fn's own handler:
 * a member cannot point one at another member's private document. The
 * refusal is the one an unknown document gets, word for word, and nothing
 * is enqueued; a document opened to them by its owner proceeds.
 * - Start's `createServerFn` is stood in by one that runs the real handler
 *   and keeps its validator, so the table below can find every action that
 *   takes a `documentId`.
 * - The queue is the stub: a job is only ever recorded, never run, so no
 *   model is called.
 */

const session = vi.hoisted(() => {
  const held: { current: { id: string; role: string } | null } = {
    current: null,
  }
  return held
})

const validators = vi.hoisted(() => new Map<unknown, (v: unknown) => unknown>())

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
    handler: (fn) => {
      const call = async (opts: { data?: unknown } = {}) =>
        fn({ data: validate === null ? opts.data : validate(opts.data) })
      if (validate !== null) validators.set(call, validate)
      return call
    },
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

const modules = {
  summarize: await import('./summarize'),
  readDeck: await import('./read-deck'),
  keyTerms: await import('./key-terms'),
  vision: await import('./vision'),
}
const { summarize } = modules.summarize
const { readDeck, readDeckAndSummarize } = modules.readDeck
const { extractKeyTerms } = modules.keyTerms
const { readWithVision } = modules.vision

const A = {
  id: 'gate-owner',
  name: 'Mireille Okonjo',
  email: 'mireille@spaces.test',
  emailVerified: true,
}
const B = {
  id: 'gate-other',
  name: 'Dag Halvorsen',
  email: 'dag@spaces.test',
  emailVerified: true,
}
type Who = typeof A | typeof B
const as = (who: Who) => {
  session.current = { id: who.id, role: 'member' }
}

const tag = () => randomUUID().slice(0, 8)

async function anEntity(kind: 'company' | 'deal' | 'document', name: string) {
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
let dealId = ''

/** What each action needs of its document before it will enqueue. */
type Shape = 'text' | 'deck' | 'legal' | 'scan'

async function aDocument(
  shape: Shape,
  owner: Who,
  visibility: 'private' | 'shared',
): Promise<string> {
  const filename = `${shape}-${tag()}.pdf`
  const id = await anEntity('document', filename)
  await db.insert(document).values({
    entityId: id,
    filename,
    mime: 'application/pdf',
    kind: shape === 'deck' ? 'deck' : shape === 'legal' ? 'legal' : 'other',
    blobSha: shape === 'scan' ? `sha-${tag()}` : null,
    extractionStatus: shape === 'scan' ? 'unsupported' : 'done',
    extractedText: shape === 'scan' ? null : 'Pro rata rights on the Series A.',
    visibility,
    authorId: owner.id,
    uploadedBy: owner.id,
  })
  if (shape === 'legal')
    await db.insert(link).values({
      fromEntityId: id,
      toEntityId: dealId,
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

/** One action: how to call it on a document, and what it needs of one. */
type Action = {
  name: string
  fn: unknown
  shape: Shape
  call: (documentId: string) => Promise<unknown>
}

const ACTIONS: ReadonlyArray<Action> = [
  {
    name: 'summarize',
    fn: summarize,
    shape: 'text',
    call: (documentId) =>
      summarize({ data: { recordId: companyId, documentId } }),
  },
  {
    name: 'readDeck',
    fn: readDeck,
    shape: 'deck',
    call: (documentId) => readDeck({ data: { documentId } }),
  },
  {
    name: 'readDeckAndSummarize',
    fn: readDeckAndSummarize,
    shape: 'deck',
    call: (documentId) =>
      readDeckAndSummarize({ data: { documentId, recordId: companyId } }),
  },
  {
    name: 'extractKeyTerms',
    fn: extractKeyTerms,
    shape: 'legal',
    call: (documentId) => extractKeyTerms({ data: { documentId } }),
  },
  {
    name: 'readWithVision',
    fn: readWithVision,
    shape: 'scan',
    call: (documentId) => readWithVision({ data: { documentId } }),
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

const enqueuedFor = (documentId: string) =>
  enqueued.filter((e) => e.data.documentId === documentId)

beforeAll(async () => {
  await db.insert(user).values([A, B]).onConflictDoNothing()
  companyId = await anEntity('company', `Fjordline Labs ${tag()}`)
  dealId = await anEntity('deal', `Fjordline Seed ${tag()}`)
})

beforeEach(() => {
  enqueued.length = 0
})

describe('the document actions take only a document the caller can read', () => {
  it('gates every exported action in these modules that takes a documentId', () => {
    const probe = { documentId: randomUUID(), recordId: randomUUID() }
    const takesDocumentId = Object.values(modules)
      .flatMap((mod) => Object.values(mod))
      .filter((fn) => {
        const validate = validators.get(fn)
        if (validate === undefined) return false
        try {
          const decoded = validate(probe)
          return (
            typeof decoded === 'object' &&
            decoded !== null &&
            'documentId' in decoded
          )
        } catch {
          return false
        }
      })
    expect(takesDocumentId.length).toBeGreaterThan(0)
    expect(new Set(takesDocumentId)).toEqual(new Set(ACTIONS.map((a) => a.fn)))
  })

  for (const action of ACTIONS) {
    describe(action.name, () => {
      it("refuses another member's private document as it refuses an unknown one, and enqueues nothing", async () => {
        const x = await aDocument(action.shape, A, 'private')
        as(B)
        const unknown = await outcome(() => action.call(randomUUID()))
        const onX = await outcome(() => action.call(x))
        expect(unknown).not.toBe('proceeded')
        expect(onX).toBe(unknown)
        expect(enqueuedFor(x)).toEqual([])
        expect(enqueued).toEqual([])
      })

      it('lets the owner run it on their own private document', async () => {
        const x = await aDocument(action.shape, A, 'private')
        as(A)
        expect(await outcome(() => action.call(x))).toBe('proceeded')
        expect(enqueuedFor(x)).toHaveLength(1)
      })

      it('lets another member run it on a shared document', async () => {
        const y = await aDocument(action.shape, A, 'shared')
        as(B)
        expect(await outcome(() => action.call(y))).toBe('proceeded')
        expect(enqueuedFor(y)).toHaveLength(1)
      })

      it('lets another member run it once the owner opens the attachment to them', async () => {
        const x = await aDocument(action.shape, A, 'private')
        await openToB(x)
        as(B)
        expect(await outcome(() => action.call(x))).toBe('proceeded')
        expect(enqueuedFor(x)).toHaveLength(1)
      })
    })
  }

  it('proceeds exactly when canRead says the caller can read the document', async () => {
    const rows: Array<{ row: string; proceeded: boolean; readable: boolean }> =
      []
    for (const action of ACTIONS)
      for (const caller of [A, B])
        for (const visibility of ['private', 'shared'] as const) {
          const id = await aDocument(action.shape, A, visibility)
          as(caller)
          const proceeded =
            (await outcome(() => action.call(id))) === 'proceeded'
          rows.push({
            row: `${action.name} ${caller.id} ${visibility}`,
            proceeded,
            readable: canRead(caller, { visibility, authorId: A.id }),
          })
          expect(enqueuedFor(id)).toHaveLength(proceeded ? 1 : 0)
        }
    expect(rows.map((r) => [r.row, r.proceeded])).toEqual(
      rows.map((r) => [r.row, r.readable]),
    )
  })

  it("answers a private document on a gone record as an unknown one, so summarize's record check cannot tell them apart", async () => {
    const x = await aDocument('text', A, 'private')
    as(B)
    const gone = randomUUID()
    const unknown = await outcome(() =>
      summarize({ data: { recordId: gone, documentId: randomUUID() } }),
    )
    const onX = await outcome(() =>
      summarize({ data: { recordId: gone, documentId: x } }),
    )
    expect(onX).toBe(unknown)
    expect(enqueued).toEqual([])
  })

  it('leaves summarizing the record itself alone', async () => {
    as(B)
    expect(
      await outcome(() =>
        summarize({ data: { recordId: companyId, documentId: null } }),
      ),
    ).toBe('proceeded')
    expect(enqueued).toHaveLength(1)
  })
})
