import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import * as router from '@tanstack/react-router'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import * as today from '#/routes/_app/today'

/**
 * Today mounted on a happy-dom `Window`: a readout is a toggle on Needs you.
 * Pressing it adds its tab after `Needs you` and keeps the rows it counted;
 * pressing it again clears both.
 */

vi.mock('sonner', () => ({
  toast: Object.assign(() => {}, { error: () => {}, success: () => {} }),
}))
// The page's own headline read is not under test: a quiet day.
vi.mock('#/lib/server-fns', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getTodayHeadlines: () => Promise.resolve({ count: 0, feeds: [] }),
}))

// Hoisted above the imports, because react-dom reads the DOM at import time.
// The page's module graph then loads at collection, which no hook timeout
// covers: cold, it takes seconds, and longer on a busy machine.
const win = await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const dom = new Window({ url: 'http://localhost/' })
  class StubObserver {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('window', dom)
  vi.stubGlobal('self', dom)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.navigator)
  vi.stubGlobal('localStorage', dom.localStorage)
  vi.stubGlobal('IntersectionObserver', StubObserver)
  vi.stubGlobal('ResizeObserver', StubObserver)
  vi.stubGlobal('scrollTo', () => {})
  vi.stubGlobal('Event', dom.Event)
  vi.stubGlobal('CustomEvent', dom.CustomEvent)
  vi.stubGlobal('MouseEvent', dom.MouseEvent)
  vi.stubGlobal('KeyboardEvent', dom.KeyboardEvent)
  for (const name of Object.getOwnPropertyNames(dom))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      vi.stubGlobal(name, Reflect.get(dom, name))
  vi.stubGlobal('getComputedStyle', dom.getComputedStyle.bind(dom))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return dom
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root

beforeEach(() => {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  document.body.replaceChildren()
})

const task = (i: number, dueDate: string) => ({
  id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
  content: `Task ${i}`,
  dueDate,
  entities: [],
  assigneeId: 'u-anika',
  assigneeName: 'Anika Rao',
})

/** Two late tasks, one due today, one meeting nobody wrote up. */
function loaded() {
  const day = new Date()
  const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  return {
    empty: false,
    tasks: {
      rows: [task(1, '2000-01-01'), task(2, '2000-01-02'), task(3, iso)],
    },
    holdings: {
      baseCurrency: 'USD',
      holdings: [],
      rollup: {
        costBasis: 0,
        realized: 0,
        unrealized: 0,
        moic: null,
        grossXirr: null,
        excludedForMissingRates: [],
      },
    },
    funnel: { daysInStage: [], medianDaysInStage: {} },
    team: [],
    dealRegistry: [],
    unfiledCount: 0,
    stoppedPlugins: [],
    attention: Promise.resolve({
      review: [],
      filedIn: {},
      moving: [],
      broken: [],
      parked: [],
      waiting: [],
      failing: [],
      imports: [],
    }),
    meetings: {
      calendar: false,
      audience: { isAdmin: true, admins: ['Anish'] },
      unwritten: [
        {
          id: '00000000-0000-4000-8000-0000000000aa',
          title: 'Flent intro',
          startsAt: '2000-01-01T09:00:00.000Z',
          record: 'Flent',
          who: null,
          sensitive: null,
        },
      ],
    },
  }
}

async function mount() {
  const component = today.Route.options.component
  if (component === undefined) throw new Error('Today has no component')
  const {
    Outlet,
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
  } = router
  const rootRoute = createRootRoute()
  const app = createRoute({
    getParentRoute: () => rootRoute,
    id: '_app',
    beforeLoad: () => ({ session: { user: { id: 'u-me', name: 'Me' } } }),
    component: () => <Outlet />,
  })
  const page = createRoute({
    getParentRoute: () => app,
    path: 'today',
    loader: () => loaded(),
    component,
  })
  const r = createRouter({
    routeTree: rootRoute.addChildren([app.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: ['/today'] }),
  })
  await act(async () => {
    await r.load()
    root.render(<RouterProvider router={r} />)
  })
}

const rowKinds = () =>
  [...document.querySelectorAll('[data-needs-row]')].map((el) =>
    el.getAttribute('data-needs-row'),
  )
const overdue = () => {
  const cell = [
    ...document.querySelectorAll('[data-readouts] button[aria-pressed]'),
  ].find((el) => el.textContent.includes('Overdue'))
  if (!cell) throw new Error('no Overdue readout')
  return cell
}
const tabs = () =>
  [
    ...document.querySelectorAll(
      '[aria-label="Needs you by kind"] [role="tab"]',
    ),
  ].map((el) => ({
    label: el.textContent,
    checked: el.getAttribute('aria-selected') === 'true',
  }))

describe("Today's readouts filter Needs you", () => {
  it('a press adds the tab after Needs you and keeps the late tasks; a second press clears it', async () => {
    await mount()
    expect(rowKinds()).toEqual(['task', 'task', 'task', 'meeting'])
    expect(overdue().getAttribute('aria-pressed')).toBe('false')

    await act(async () => {
      overdue().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(overdue().getAttribute('aria-pressed')).toBe('true')
    expect(rowKinds()).toEqual(['task', 'task'])
    expect(tabs().slice(0, 2)).toEqual([
      { label: 'Needs you4', checked: false },
      { label: 'Overdue2', checked: true },
    ])

    await act(async () => {
      overdue().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(overdue().getAttribute('aria-pressed')).toBe('false')
    expect(rowKinds()).toEqual(['task', 'task', 'task', 'meeting'])
    expect(tabs().map((s) => s.label)).not.toContain('Overdue2')
    expect(tabs().at(0)).toEqual({ label: 'Needs you4', checked: true })
  })
})
