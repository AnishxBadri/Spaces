import { Window } from 'happy-dom'
import { act } from 'react'
import type { Root, createRoot as CreateRoot } from 'react-dom/client'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type * as DefinitionModule from './term-definition'
import type * as RouterModule from '@tanstack/react-router'
import type * as ClockModule from '#/components/clock'
import type { HistoryRow } from '@spaces/core/standing/history'

/**
 * The term page's definition, mounted under a memory router on a happy-dom
 * `Window`: the day under it opens the history window over the page, from
 * the address, with the term's name in its head. The read is a stub.
 */

const history = vi.hoisted(() => ({
  read: vi.fn(async (): Promise<Array<HistoryRow>> => []),
}))

vi.mock('#/lib/server-fns', () => ({
  getTermDefinitionHistory: history.read,
}))

class StubObserver {
  observe() {}
  disconnect() {}
}

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let definition: typeof DefinitionModule
let router: typeof RouterModule
let clock: typeof ClockModule

beforeAll(async () => {
  vi.stubGlobal('window', win)
  vi.stubGlobal('self', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', win.navigator)
  vi.stubGlobal('IntersectionObserver', StubObserver)
  vi.stubGlobal('scrollTo', () => {})
  // The history window is a Radix dialog: its focus scope and portal reach
  // for the rest of the DOM's classes, Node's own events not among them.
  vi.stubGlobal('Event', win.Event)
  vi.stubGlobal('CustomEvent', win.CustomEvent)
  vi.stubGlobal('MouseEvent', win.MouseEvent)
  vi.stubGlobal('KeyboardEvent', win.KeyboardEvent)
  for (const name of Object.getOwnPropertyNames(win))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      vi.stubGlobal(name, Reflect.get(win, name))
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  definition = await import('./term-definition')
  router = await import('@tanstack/react-router')
  clock = await import('#/components/clock')
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root

beforeEach(() => {
  history.read.mockClear()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

const TERM_ID = '00000000-0000-4000-8000-0000000000a1'
const CLOCK_NOW = '2026-10-26T12:00:00.000Z'

const rows: Array<HistoryRow> = [
  {
    kind: 'wording',
    id: 'l3',
    text: 'Twelve times this month’s recurring revenue.',
    author: 'Priya Raman',
    from: '2026-10-12T10:00:00.000Z',
    to: null,
  },
  {
    kind: 'gap',
    from: '2026-10-01T10:00:00.000Z',
    to: '2026-10-12T10:00:00.000Z',
  },
  {
    kind: 'wording',
    id: 'l1',
    text: 'Annual recurring revenue.',
    author: null,
    from: '2026-09-04T10:00:00.000Z',
    to: '2026-10-01T10:00:00.000Z',
  },
]

async function mount(
  opts: {
    definitionMd?: string
    definitionSince?: string | null
    url?: string
  } = {},
) {
  const { TermDefinition } = definition
  const { RouterProvider, createMemoryHistory, createRootRoute, createRouter } =
    router
  const rootRoute = createRootRoute({
    component: () => (
      <TermDefinition
        termId={TERM_ID}
        name="ARR"
        definitionMd={
          opts.definitionMd ?? 'Twelve times this month’s recurring revenue.'
        }
        definitionSince={
          opts.definitionSince === undefined
            ? '2026-10-12T10:00:00.000Z'
            : opts.definitionSince
        }
      />
    ),
  })
  const r = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [opts.url ?? '/'] }),
  })
  await act(async () => {
    await r.load()
    root.render(
      <clock.ClockProvider now={CLOCK_NOW}>
        <RouterProvider router={r} />
      </clock.ClockProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return r
}

const text = (el: Element | null) => (el?.textContent ?? '').trim()

const dayButton = () =>
  Array.from(document.querySelectorAll('button')).find((b) =>
    (b.getAttribute('aria-label') ?? '').startsWith('Definition history'),
  ) ?? null

const historyRows = () =>
  Array.from(document.querySelectorAll('[data-history-row]')).map((r) =>
    Array.from(r.querySelectorAll('p, span'))
      .map((part) => text(part))
      .join(' '),
  )

describe('the term’s definition', () => {
  it('prints the live definition’s day under it, and it opens the history with the term’s name', async () => {
    history.read.mockResolvedValue(rows)
    const r = await mount()
    const card = document.querySelector('[aria-label="Definition"]')
    const day = dayButton()
    if (!day) throw new Error('no day')
    expect(card?.contains(day)).toBe(true)
    expect(text(day)).toBe('12 Oct')
    expect(day.className).toContain('decoration-dotted')
    expect(day.className).toContain('mono')
    await act(async () => {
      day.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(r.state.location.search).toMatchObject({
      modal: 'definition-history',
    })
    expect(history.read).toHaveBeenCalledWith({ data: { termId: TERM_ID } })
    const dialog = document.querySelector('[role="dialog"]')
    expect(text(dialog?.querySelector('h2') ?? null)).toBe('Definition')
    expect(text(dialog)).toContain('ARR')
    expect(historyRows()).toEqual([
      'Twelve times this month’s recurring revenue. Priya Raman since 12 Oct',
      'No definition 1 Oct – 12 Oct',
      'Annual recurring revenue. 4 Sep – 1 Oct',
    ])
  })

  it('reopens from the address alone', async () => {
    history.read.mockResolvedValue(rows)
    await mount({ url: '/?modal=definition-history' })
    expect(historyRows()).toHaveLength(3)
  })

  it('prints no day for a term with no definition', async () => {
    await mount({ definitionMd: '', definitionSince: null })
    expect(text(document.querySelector('[aria-label="Definition"] p'))).toBe(
      'No definition yet.',
    )
    expect(dayButton()).toBeNull()
    expect(history.read).not.toHaveBeenCalled()
  })
})
