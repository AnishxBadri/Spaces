import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecordLoadFailed } from '#/components/record/record-parts'
import { towardClient } from '#/lib/failures'
import { effectFn } from '#/lib/server/effect'
import { serverQuery } from '#/lib/server/query'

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
