import { AsyncLocalStorage } from 'node:async_hooks'
import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecordLoadFailed } from '#/components/record/record-parts'
import { towardClient } from '#/lib/failures'
import { effectFn } from '#/lib/server/effect'
import { serverQuery } from '#/lib/server/query'
import type * as Shared from '#/lib/server/shared'
import type * as TagMany from '#/lib/spaces/tag-many'

/**
 * A query the driver refuses, from the program to the screen: the server
 * logs the driver's text, the client's copy carries only the tag and the
 * area's line, and the error screen prints that line.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/notes' })
  for (const key of [
    'window',
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'Text',
    'DocumentFragment',
    'Event',
    'MouseEvent',
  ])
    Reflect.set(globalThis, key, Reflect.get(win, key))
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
}))

vi.mock('#/lib/server/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof Shared>()),
  requireUser: () => Promise.resolve({ id: 'u1' }),
}))

// The batch's transaction fails with the driver's error as its cause.
const tagManyDriver = Object.assign(new Error('deadlock detected'), {
  code: '40P01',
  severity: 'ERROR',
})
vi.mock('#/lib/spaces/tag-many', async (importOriginal) => {
  const real = await importOriginal<typeof TagMany>()
  return {
    ...real,
    tagManyProgram: () =>
      Effect.fail(new real.TagManyFailed({ cause: tagManyDriver })),
  }
})

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
  vi.restoreAllMocks()
})

function mount(node: ReactNode): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  act(() => root?.render(node))
  return el
}

/** What the serializer sends for an error: every own property, nested too. */
const wire = (error: unknown): string =>
  error instanceof Error
    ? JSON.stringify(error, Object.getOwnPropertyNames(error))
    : JSON.stringify(error)

describe('a query the driver refuses', () => {
  it('shows the area’s line and logs the driver’s text on the server', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const driver = Object.assign(new Error('relation "x" does not exist'), {
      code: '42P01',
      severity: 'ERROR',
    })
    const failure = await effectFn(() =>
      serverQuery(() => Promise.reject(driver), 'notes'),
    )().then(
      () => null,
      (e: unknown) => e,
    )
    expect(failure).toMatchObject({
      _tag: 'ServerQueryFailed',
      message: "Couldn't load notes.",
    })
    expect(log).toHaveBeenCalledWith(
      "[ServerQueryFailed] Couldn't load notes.",
      driver,
    )

    // The seam on the way to the client: logged once already, and the copy
    // keeps the tag and the line but not the cause.
    const sent = towardClient(failure)
    expect(log).toHaveBeenCalledTimes(1)
    expect(wire(failure)).toContain('relation')
    expect(wire(sent)).not.toContain('relation')
    expect(sent).toMatchObject({
      _tag: 'ServerQueryFailed',
      message: "Couldn't load notes.",
    })

    const el = mount(<RecordLoadFailed error={sent} />)
    expect(el.textContent).toContain("Couldn't load notes.")
    expect(el.textContent).not.toContain('relation')
  })
})

describe('a handler that words its own failure', () => {
  it('logs the cause before the sentence replaces it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { tagManyIntoSpace } = await import('#/lib/server/companies')
    // An uncompiled server fn reads its options from the Start context, which
    // only a request sets; the storage it reads is a global, so a bare one
    // stands in for the request.
    const startStorage: unknown = Reflect.get(
      globalThis,
      Symbol.for('tanstack-start:start-storage-context'),
    )
    if (!(startStorage instanceof AsyncLocalStorage))
      throw new Error('no Start storage')
    const id = '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11'
    const failure = await startStorage
      .run({ startOptions: {} }, () =>
        tagManyIntoSpace({ data: { spaceId: id, entityIds: [id] } }),
      )
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(failure).toMatchObject({
      _tag: 'AddToSpaceRefused',
      message: 'Could not add to the space',
    })
    expect(log).toHaveBeenCalledWith(
      "[TagManyFailed] Couldn't save the space.",
      tagManyDriver,
    )
  })
})

describe('a dismiss the driver refuses', () => {
  it('shows the plain line and logs the driver’s error once', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db } = await import('@spaces/db')
    const driver = Object.assign(
      new Error('update "duplicate_candidate" violates check constraint'),
      { code: '23514', severity: 'ERROR' },
    )
    vi.spyOn(db, 'update').mockImplementation(() => {
      throw driver
    })
    const { dismissDuplicate } = await import('#/lib/server/inbox')
    const startStorage: unknown = Reflect.get(
      globalThis,
      Symbol.for('tanstack-start:start-storage-context'),
    )
    if (!(startStorage instanceof AsyncLocalStorage))
      throw new Error('no Start storage')
    const failure = await startStorage
      .run({ startOptions: {} }, () =>
        dismissDuplicate({
          data: { candidateId: '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11' },
        }),
      )
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(failure).toMatchObject({
      _tag: 'DismissFailed',
      message: 'Could not dismiss the pair',
    })
    expect(log).toHaveBeenCalledWith(
      '[DuplicateDismissFailed] Could not dismiss the pair',
      driver,
    )

    // The card's copy says the line alone, and the seam logs nothing more.
    const sent = towardClient(failure)
    expect(log).toHaveBeenCalledTimes(1)
    expect(wire(sent)).not.toContain('duplicate_candidate')
  })
})

describe('a held dismiss the driver refuses', () => {
  it('says the plain line and leaves the driver’s error in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db } = await import('@spaces/db')
    const driver = Object.assign(
      new Error('update "duplicate_candidate" violates check constraint'),
      { code: '23514', severity: 'ERROR' },
    )
    vi.spyOn(db, 'update').mockImplementation(() => {
      throw driver
    })
    const { runHeldDecisionProgram } = await import('#/lib/inbox/held-commit')

    const outcome = await Effect.runPromise(
      runHeldDecisionProgram(
        {
          verb: 'dismiss-duplicate',
          candidateId: '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11',
        },
        { id: 'held-dismisser', admin: false },
      ),
    )

    expect(outcome).toEqual({
      ok: false,
      message: 'Could not dismiss the pair',
    })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      '[DuplicateDismissFailed] Could not dismiss the pair',
      driver,
    )
  })
})
