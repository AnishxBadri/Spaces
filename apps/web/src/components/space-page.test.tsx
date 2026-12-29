import { Window } from 'happy-dom'
import { act } from 'react'
import { ClockProvider } from '#/components/clock'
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

import type * as PageModule from './space-page'
import type * as OverviewModule from './space-overview'
import type * as RailRowModule from './record/space-rail-row'
import type { Space } from './space-tabs'
import type { SensitivityState } from './sensitive-toggle'
import type * as RouterModule from '@tanstack/react-router'
import type { SpaceTab } from '#/lib/spaces/page'
import type { FeedSource, SpaceWatching } from '#/lib/server-fns'

/**
 * The space page, mounted under a memory
 * router on a happy-dom `Window`: the head, the rail, the tabs and the
 * Overview with its readouts. Server fns are stubs; the toast is captured so
 * the untag's Undo can be pressed.
 */

const fns = vi.hoisted(() => {
  const made = new Map<string, ReturnType<typeof vi.fn>>()
  const get = (name: string) => {
    let fn = made.get(name)
    if (!fn) {
      fn = vi.fn(async () => [])
      made.set(name, fn)
    }
    return fn
  }
  return { get, made }
})

vi.mock('#/lib/server-fns', () => {
  const names = [
    'addSpaceWatch',
    'archiveSpace',
    'askWebSources',
    'clipUrl',
    'createNote',
    'createSpace',
    'createTerm',
    'deleteDocument',
    'deleteTerm',
    'editFeed',
    'finalizeDocumentUpload',
    'getDocumentDownloadUrl',
    'getDocumentText',
    'getSpaceCriteriaHistory',
    'getSpaceReads',
    'listEntityTasks',
    'listSpaces',
    'moveIntoSubspace',
    'moveSpace',
    'prepareDocumentUpload',
    'previewFeed',
    'recheckSpace',
    'recheckSpaceStatus',
    'removeFeed',
    'renameSpace',
    'restoreSpace',
    'runWatchNow',
    'saveSpaceAsTemplate',
    'searchEntities',
    'setEntitySensitive',
    'setSpaceCriteria',
    'setTaskDone',
    'tagIntoSpace',
    'untagFromSpace',
    'updateTerm',
  ]
  fns.get('recheckSpaceStatus').mockResolvedValue({ state: 'idle' })
  // The Tasks section's read: none open.
  fns
    .get('listEntityTasks')
    .mockResolvedValue({ rows: [], total: 0, readerId: '' })
  return Object.fromEntries(names.map((n) => [n, fns.get(n)]))
})

const toasts = vi.hoisted(() => {
  type Action = { label: string; onClick: () => void }
  const shown: Array<{ message: string; action?: Action }> = []
  const toast = Object.assign(
    (message: string, opts?: { action?: Action }) => {
      shown.push(opts?.action ? { message, action: opts.action } : { message })
    },
    { error: () => {}, success: () => {} },
  )
  return { shown, toast }
})

vi.mock('sonner', () => ({ toast: toasts.toast }))

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let page: typeof PageModule
let overview: typeof OverviewModule
let router: typeof RouterModule
let railRow: typeof RailRowModule

/** The space's status stream, fed by hand: what `/api/job-status` would send. */
class FakeEventSource {
  static readonly CLOSED = 2
  static opened: Array<FakeEventSource> = []
  readonly url: string
  readyState = 1
  private readonly listeners = new Map<
    string,
    Array<(message: { data: string }) => void>
  >()
  constructor(url: string) {
    this.url = url
    FakeEventSource.opened.push(this)
  }
  addEventListener(type: string, fn: (message: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  close() {
    this.readyState = FakeEventSource.CLOSED
  }
  emit(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? [])
      fn({ data: JSON.stringify(data) })
  }
}

class StubObserver {
  observe() {}
  disconnect() {}
}

beforeAll(async () => {
  vi.stubGlobal('window', win)
  vi.stubGlobal('self', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', win.navigator)
  vi.stubGlobal('localStorage', win.localStorage)
  vi.stubGlobal('HTMLElement', win.HTMLElement)
  vi.stubGlobal('Element', win.Element)
  vi.stubGlobal('Node', win.Node)
  vi.stubGlobal('MouseEvent', win.MouseEvent)
  vi.stubGlobal('KeyboardEvent', win.KeyboardEvent)
  vi.stubGlobal('IntersectionObserver', StubObserver)
  vi.stubGlobal('scrollTo', () => {})
  vi.stubGlobal('EventSource', FakeEventSource)
  // The Add watch window is a Radix dialog: its focus scope and portal
  // reach for the rest of the DOM's classes.
  vi.stubGlobal('Event', win.Event)
  vi.stubGlobal('CustomEvent', win.CustomEvent)
  for (const name of Object.getOwnPropertyNames(win))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      vi.stubGlobal(name, Reflect.get(win, name))
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  page = await import('./space-page')
  overview = await import('./space-overview')
  router = await import('@tanstack/react-router')
  railRow = await import('./record/space-rail-row')
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root

beforeEach(() => {
  localStorage.clear()
  toasts.shown.length = 0
  FakeEventSource.opened = []
  for (const fn of fns.made.values()) fn.mockClear()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

const company = (
  id: string,
  name: string,
  stage: string | null,
  deals: number,
  filedAt: string,
): Space['companies'][number] => ({
  id,
  name,
  stage,
  geo: 'London',
  taggedVia: 'manual',
  strength: 'does',
  filedAt,
  deals,
})

const spc: Space = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Property ops',
  slug: 'property-ops',
  path: 'proptech.property_ops',
  parentId: '00000000-0000-4000-8000-000000000002',
  isSeeded: false,
  criteria: null,
  createdAt: '2026-09-16T10:00:00.000Z',
  lastFiled: { on: '2026-10-06T09:00:00.000Z', days: 2 },
  stageOptions: [
    { id: 'pre_seed', label: 'Pre-seed' },
    { id: 'seed', label: 'Seed' },
    { id: 'series_a', label: 'Series A' },
    { id: 'bootstrapped', label: 'Bootstrapped' },
  ],
  archive: null,
  archivedUnder: null,
  ancestors: [{ id: '00000000-0000-4000-8000-000000000002', name: 'Proptech' }],
  parent: {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Proptech',
    path: 'proptech',
    archived: false,
  },
  children: [
    {
      id: '00000000-0000-4000-8000-000000000003',
      name: 'Leasing',
      companies: 2,
      memos: 0,
    },
  ],
  companies: [
    company('c1', 'Tenantry', 'seed', 0, '2026-10-06T09:00:00.000Z'),
    company('c2', 'Arbor', 'series_a', 2, '2026-10-01T09:00:00.000Z'),
    company('c3', 'Corbel', 'bootstrapped', 0, '2026-09-20T09:00:00.000Z'),
  ],
  records: [],
  filed: [
    {
      id: 'n1',
      title: 'Property ops thesis',
      kind: 'memo',
      snippet: 'Operators win.',
      updatedAt: '2026-10-05T09:00:00.000Z',
    },
  ],
  sources: [],
  inheritedSources: [],
  contacts: [],
  inheritedContacts: [
    {
      id: 'p1',
      name: 'Ada Lane',
      headline: 'CEO',
      companies: 'Tenantry',
      companyId: 'c1',
      companyName: 'Tenantry',
    },
  ],
  notes: [
    { id: 'n2', title: 'Market map', updatedAt: '2026-10-04T09:00:00.000Z' },
  ],
}

const terms = [
  {
    id: 't1',
    name: 'NOI',
    aliases: [],
    definitionMd: 'Net operating income.',
    spaceId: spc.id,
    spaceName: spc.name,
  },
  {
    id: 't2',
    name: 'Cap rate',
    aliases: [],
    definitionMd: 'Income over value.',
    spaceId: '00000000-0000-4000-8000-000000000002',
    spaceName: 'Proptech',
  },
]

/** What the server holds now; a stubbed write may change it. */
const served: { current: SpaceWatching } = {
  current: { watches: [], engines: [], installed: [], feeds: [], moving: [] },
}

/** No watch, no engine: the lanes' resting state. */
const noWatches: SpaceWatching = {
  watches: [],
  engines: [],
  installed: [],
  feeds: [],
  moving: [],
}

/**
 * The page under a root route whose loads re-read `served`, so a
 * `router.invalidate()` after a save draws what the server now holds.
 */
async function mount(
  tab: SpaceTab,
  onTabChange = (_: SpaceTab) => {},
  watching: SpaceWatching = noWatches,
  opts: {
    into?: string
    space?: Space
    sensitivity?: SensitivityState
    /** When the live criteria began, for the rail's day. */
    lineSince?: string
    /** The address the page opens on. */
    url?: string
  } = {},
) {
  const shown = opts.space ?? spc
  const { SpacePageView } = page
  const {
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRouter,
    useRouterState,
  } = router
  served.current = watching
  function Root() {
    // Each load (an invalidate included) re-renders and re-reads `served`.
    useRouterState({ select: (s) => s.matches.at(0)?.updatedAt })
    return (
      <SpacePageView
        spc={shown}
        terms={terms}
        sensitivity={opts.sensitivity ?? { sensitivity: 'normal', own: false }}
        watching={served.current}
        recheck={{
          count: 0,
          lineSince: opts.lineSince ?? null,
          groups: { mayNowBelong: 0, mayNoLongerBelong: 0 },
        }}
        tab={tab}
        into={opts.into ?? null}
        onTabChange={onTabChange}
      />
    )
  }
  const rootRoute = createRootRoute({ loader: () => null, component: Root })
  const r = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [opts.url ?? '/'] }),
  })
  await act(async () => {
    await r.load()
    root.render(
      <ClockProvider now={CLOCK_NOW}>
        <RouterProvider router={r} />
      </ClockProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return r
}

const header = () => {
  const el = document.querySelector('header')
  if (!el) throw new Error('no header')
  return el
}

const text = (el: Element | null) => (el?.textContent ?? '').trim()

const buttonNamed = (name: RegExp) => {
  const hit = Array.from(document.querySelectorAll('button')).find((b) =>
    name.test(b.getAttribute('aria-label') ?? text(b)),
  )
  if (!hit) throw new Error(`no button ${name}`)
  return hit
}

/** The instant the pages' dates are printed against. */
const CLOCK_NOW = '2026-10-26T12:00:00.000Z'

describe('the space head', () => {
  it('draws the stamp after the name, then the path of ancestors, one rule under', async () => {
    await mount('notes')
    const head = header()
    expect(text(head.querySelector('[data-stamp]'))).toBe('Space')
    expect(head.querySelector('[data-head-stamps]')?.children).toHaveLength(1)
    const path = head.querySelector(
      '[data-suffix] nav[aria-label="Breadcrumb"]',
    )
    expect(text(path)).toContain('Spaces')
    expect(text(path)).toContain('Proptech')
    expect(text(path)).not.toContain('created')
    expect(head.className).toContain('border-hairline')
    expect(head.className).not.toContain('double-rule')
    expect(text(head.querySelector('h1'))).toBe('Property ops')
  })

  const headButtons = () =>
    Array.from(header().querySelectorAll('button'))
      .filter(
        (b) => !(b.getAttribute('aria-label') ?? '').startsWith('More for'),
      )
      .map((b) => text(b))

  it('is ··· only: no Sensitive, Note here or Add watch, even with an engine installed', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
    })
    expect(headButtons()).toEqual([])
    expect(buttonNamed(/^More for Property ops$/)).not.toBeNull()
    expect(header().querySelector('[role="switch"]')).toBeNull()
  })

  it('locks the stamp while the space is sensitive', async () => {
    await mount('notes', undefined, noWatches, {
      sensitivity: {
        sensitivity: 'sensitive',
        via: { kind: 'own' },
        own: true,
      },
    })
    const stamp = header().querySelector('[data-stamp]')
    expect(stamp?.getAttribute('data-stamp')).toBe('sensitive')
    expect(text(stamp)).toBe('SpaceSensitive')
  })

  it('draws no readout strip in the head: the readouts are the Overview tab’s', async () => {
    await mount('overview')
    expect(header().querySelector('[data-readouts]')).toBeNull()
    expect(header().querySelector('[data-stage-bar]')).toBeNull()
  })
})

describe('the rail', () => {
  it('holds Criteria, Watching and Map, and no Glossary, Tasks or What’s moving', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
      watches: [watch('w1', 'Orbital fabs')],
    })
    const column = document.querySelector('aside[aria-label="Details"]')
    const sections = Array.from(
      column?.querySelectorAll('section[aria-label]') ?? [],
    ).map((s) => s.getAttribute('aria-label'))
    expect(sections).toEqual(['Criteria', 'Watching', 'Map'])
    expect(text(column)).not.toMatch(/Glossary|Tasks|What’s moving/)
    // Printed on the ground: no fill, no border, 320px wide.
    expect(column?.className).not.toMatch(/\b(bg-|border)/)
    expect(column?.className).toContain('xl:w-80')
  })

  it('stands in a fixed pane at xl: the rail and the open tab each scroll on their own', async () => {
    await mount('notes')
    const shell = document.querySelector('[data-pane-from="xl"]')
    expect(shell?.className).toContain('xl:h-dvh')
    const column = shell?.querySelector('[data-record-rail]')
    expect(column?.className).toContain('xl:overflow-y-auto')
    expect(column?.className).not.toMatch(/\bxl:sticky\b/)
    const folder = shell?.querySelector('[data-folder-scroll]')
    expect(folder?.getAttribute('role')).toBe('tabpanel')
    expect(folder?.className).toContain('xl:overflow-y-auto')
  })

  it('heads Map with its count of subspaces and ends it on + Subspace', async () => {
    await mount('notes')
    const map = lane('Map')
    expect(text(map.querySelector('h2')?.parentElement ?? null)).toBe(
      'Map1 sub',
    )
    const rows = Array.from(map.querySelectorAll('li')).map((li) => text(li))
    expect(rows).toEqual(['↑Proptech', 'Leasing2 companies', 'Subspace'])
  })

  it('opens the glossary from ···, marking an inherited term with the space it came from', async () => {
    await mount('notes')
    expect(document.querySelector('[data-term="NOI"]')).toBeNull()
    await chooseFromMenu('Glossary…')
    const inherited = document.querySelector('[data-term="Cap rate"]')
    expect(text(inherited)).toContain('from Proptech')
    const own = document.querySelector('[data-term="NOI"]')
    expect(text(own)).not.toContain('from')
  })

  it('caps the glossary window’s height and scrolls its body, so + Term stays reachable', async () => {
    await mount('notes')
    await chooseFromMenu('Glossary…')
    const sheet = document.querySelector('[role="dialog"]')
    expect(sheet?.classList.contains('max-h-[85vh]')).toBe(true)
    const term = document.querySelector('[data-term="NOI"]')
    const scroller = term?.closest('.overflow-y-auto')
    expect(scroller).not.toBeNull()
    expect(sheet?.contains(scroller ?? null)).toBe(true)
    expect(scroller?.classList.contains('min-h-0')).toBe(true)
  })
})

describe('the criteria history', () => {
  const withCriteria = { ...spc, criteria: 'Software for landlords.' }
  const rows = [
    {
      kind: 'wording' as const,
      id: 'l2',
      text: 'Software for landlords.',
      author: 'Priya Raman',
      from: '2026-10-12T10:00:00.000Z',
      to: null,
    },
    {
      kind: 'gap' as const,
      author: 'Ana Ruiz',
      from: '2026-10-01T10:00:00.000Z',
      to: '2026-10-12T10:00:00.000Z',
    },
    {
      kind: 'wording' as const,
      id: 'l1',
      text: 'Software for property managers.',
      author: null,
      from: '2026-09-04T10:00:00.000Z',
      to: '2026-10-01T10:00:00.000Z',
    },
  ]
  const historyRows = () =>
    Array.from(document.querySelectorAll('[data-history-row]')).map((r) =>
      Array.from(r.querySelectorAll('p, span'))
        .map((part) => text(part))
        .join(' '),
    )

  it('prints the live criteria’s day under the text, and it opens the history', async () => {
    fns.get('getSpaceCriteriaHistory').mockResolvedValue(rows)
    const r = await mount('overview', undefined, noWatches, {
      space: withCriteria,
      lineSince: '2026-10-12T10:00:00.000Z',
    })
    const day = buttonNamed(/^Criteria history/)
    expect(text(day)).toBe('12 Oct')
    expect(day.className).toContain('decoration-dotted')
    await act(async () => {
      day.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(r.state.location.search).toMatchObject({
      modal: 'criteria-history',
    })
    expect(fns.get('getSpaceCriteriaHistory')).toHaveBeenCalledWith({
      data: { spaceId: spc.id },
    })
    expect(historyRows()).toEqual([
      'Software for landlords. Priya Raman since 12 Oct',
      'No criteria Ana Ruiz 1 Oct – 12 Oct',
      'Software for property managers. 4 Sep – 1 Oct',
    ])
  })

  it('reopens from the address alone', async () => {
    fns.get('getSpaceCriteriaHistory').mockResolvedValue(rows)
    await mount('overview', undefined, noWatches, {
      space: withCriteria,
      lineSince: '2026-10-12T10:00:00.000Z',
      url: '/?modal=criteria-history',
    })
    expect(historyRows()).toHaveLength(3)
  })

  it('prints no day for a space with no criteria', async () => {
    await mount('overview')
    expect(
      Array.from(document.querySelectorAll('button')).some((b) =>
        (b.getAttribute('aria-label') ?? '').startsWith('Criteria history'),
      ),
    ).toBe(false)
  })
})

describe('what the AI reads', () => {
  const reads = {
    mandate: null,
    criteria: [
      { id: 'c1', text: 'Software for landlords.', source: { kind: 'here' } },
    ],
    memory: [],
    terms: [],
  }
  const bandLabels = () =>
    Array.from(
      document.querySelectorAll('[data-slot="dialog-content"] [data-band]'),
    ).map((b) => text(b))

  it('opens from ··· over the page, and Back closes it', async () => {
    fns.get('getSpaceReads').mockResolvedValue(reads)
    const r = await mount('overview')
    await chooseFromMenu('What the AI reads…')
    expect(r.state.location.search).toMatchObject({ modal: 'reads' })
    expect(fns.get('getSpaceReads')).toHaveBeenCalledWith({
      data: { spaceId: spc.id },
    })
    expect(bandLabels()).toEqual(['Criteria'])
    await act(async () => {
      r.history.back()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(r.state.location.search).not.toHaveProperty('modal')
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
  })

  it('reopens from the address alone', async () => {
    fns.get('getSpaceReads').mockResolvedValue(reads)
    await mount('overview', undefined, noWatches, { url: '/?modal=reads' })
    expect(bandLabels()).toEqual(['Criteria'])
  })
})

describe('the tabs', () => {
  it('shows Overview first, then five tabs counted when they hold something, empty ones graphite with none', async () => {
    await mount('notes')
    const list = document.querySelector('[role="tablist"]')
    expect(list?.className).toContain('h-11')
    // The folder bar stands on the ground with no fill of its own.
    expect(list?.className).toContain('before:bg-hairline')
    expect(list?.className).not.toMatch(/(^|\s)bg-/)
    const all = Array.from(document.querySelectorAll('[role="tab"]'))
    expect(all.map((t) => text(t))).toEqual([
      'Overview',
      'Companies3',
      'Notes2',
      'Files',
      'People1',
      'Records',
    ])
    expect(all.at(0)?.className).not.toContain('text-graphite')
    const files = all.at(3)
    expect(files?.querySelector('[data-tab-count]')).toBeNull()
    expect(files?.className).toContain('text-graphite')
    expect(text(document.querySelector('[aria-selected="true"]'))).toMatch(
      /^Notes/,
    )
  })

  it('hands a tab change to the route', async () => {
    const changed: Array<SpaceTab> = []
    await mount('overview', (t) => changed.push(t))
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
        .at(1)
        ?.click()
    })
    expect(changed).toEqual(['companies'])
  })
})

describe('the Overview tab', () => {
  it('reads In pipeline, Last filed and the funding-stage bar', async () => {
    await mount('overview')
    const cells = Array.from(document.querySelectorAll('[data-readout]'))
    expect(cells.map((c) => text(c.lastElementChild))).toEqual([
      'In pipeline',
      'Last filed',
      'Funding stage',
    ])
    expect(text(cells.at(0)?.firstElementChild ?? null)).toBe('1 of 3')
    expect(text(cells.at(1)?.firstElementChild ?? null)).toBe('6 Oct')
    expect(cells.at(2)?.querySelector('[data-stage-bar]')).not.toBeNull()
  })

  it('counts no adjacent filing in the tab, the readouts or the pipeline split', async () => {
    const adjacent: Space['companies'][number] = {
      ...company('c4', 'Lintel', 'seed', 3, '2026-10-02T09:00:00.000Z'),
      strength: 'adjacent',
    }
    await mount('overview', undefined, noWatches, {
      space: { ...spc, companies: [...spc.companies, adjacent] },
    })
    const cells = Array.from(document.querySelectorAll('[data-readout]'))
    expect(text(cells.at(0)?.firstElementChild ?? null)).toBe('1 of 3')
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
    expect(text(tabs.at(1) ?? null)).toBe('Companies3')
  })

  it('stacks the readouts below md, one ruled row each, and runs them as a strip from md', async () => {
    await mount('overview')
    const strip = document.querySelector('[data-overview-readouts]')
    const cls = (el: Element | null | undefined) =>
      (el?.className ?? '').split(/\s+/)
    expect(cls(strip)).toEqual(
      expect.arrayContaining(['flex-col', 'md:flex-row', 'md:h-19']),
    )
    // No fixed width below md: nothing runs past a phone's edge.
    const cells = Array.from(document.querySelectorAll('[data-readout]'))
    for (const c of cells)
      expect(cls(c).filter((k) => /^w-/.test(k))).toEqual([])
    expect(cls(cells.at(1))).toEqual(
      expect.arrayContaining(['border-t', 'md:border-t-0']),
    )
  })

  it('draws Tasks with none open as its one Tasks + row', async () => {
    await mount('overview')
    const row = buttonNamed(/^Tasks\+$/)
    expect(row.hasAttribute('data-empty-row')).toBe(true)
    expect(row.closest('[data-overview]')).not.toBeNull()
  })

  it('lists the latest companies, newest filing first, and links to the tab', async () => {
    const changed: Array<SpaceTab> = []
    await mount('overview', (t) => changed.push(t))
    const latest = lane('Latest companies')
    expect(
      Array.from(latest.querySelectorAll('[data-company]')).map((li) =>
        text(li),
      ),
    ).toEqual([
      'TenantrySeed6 Oct',
      'ArborSeries A1 Oct',
      'CorbelBootstrapped20 Sep',
    ])
    await act(async () => buttonNamed(/^All companies ›$/).click())
    expect(changed).toEqual(['companies'])
  })

  it('is Tasks + and Companies + for a space with nothing filed', async () => {
    await mount('overview', undefined, undefined, {
      space: { ...spc, companies: [], lastFiled: null },
    })
    expect(document.querySelector('[data-overview-readouts]')).toBeNull()
    expect(
      Array.from(
        document.querySelectorAll('[data-overview] [data-empty-row]'),
      ).map((b) => text(b)),
    ).toEqual(['Tasks+', 'Companies+'])
  })
})

describe('the Notes tab', () => {
  it('filters All, Filed here and Mentions, and says Referenced nowhere', async () => {
    await mount('notes')
    const group = document.querySelector('[aria-label="Show notes"]')
    expect(
      Array.from(group?.querySelectorAll('button') ?? []).map((b) => text(b)),
    ).toEqual(['All 2', 'Filed here 1', 'Mentions 1'])
    // All: the filed notes, then the mentions.
    expect(buttonNamed(/^All/).getAttribute('aria-pressed')).toBe('true')
    expect(document.body.textContent).toContain('Property ops thesis')
    expect(document.body.textContent).toContain('Market map')
    await act(async () => buttonNamed(/^Filed here/).click())
    expect(document.body.textContent).toContain('Property ops thesis')
    expect(document.body.textContent).not.toContain('Market map')
    await act(async () => buttonNamed(/^Mentions/).click())
    expect(document.body.textContent).toContain('Market map')
    expect(document.body.textContent).not.toContain('Property ops thesis')
    expect(document.body.textContent).not.toMatch(/Referenced/i)
  })

  it('draws its rows in full ink on a live space', async () => {
    await mount('notes')
    expect(document.querySelector('h3')?.className).not.toContain(
      'text-graphite',
    )
  })
})

describe('the Companies tab', () => {
  const rowNames = () =>
    Array.from(document.querySelectorAll('a[href^="/companies/"]')).map((a) =>
      text(a.querySelector('.font-medium')),
    )

  it('heads its lanes Company · Funding stage · Pipeline · Location, sorted by Funding stage', async () => {
    await mount('companies')
    const heads = document.querySelector('[data-lane-heads]')
    expect(
      Array.from(heads?.querySelectorAll('span') ?? [])
        .map((s) => text(s))
        .filter(Boolean),
    ).toEqual(['Company', 'Funding stage', 'Pipeline', 'Location'])
    const sort = buttonNamed(/^Sort companies$/)
    expect(text(sort)).toBe('Funding stage')
    expect(text(sort.parentElement)).toBe('SortFunding stage')
  })

  it('switches All · In pipeline · Watching on a Segmented, counted', async () => {
    await mount('companies')
    const group = document.querySelector('[aria-label="Show companies"]')
    expect(group?.getAttribute('role')).toBe('radiogroup')
    expect(
      Array.from(group?.querySelectorAll('[role="radio"]') ?? []).map((b) =>
        text(b),
      ),
    ).toEqual(['All', 'In pipeline1', 'Watching2'])
  })

  it('folds past ten rows under a foot that counts the rest by stage', async () => {
    const many = Array.from({ length: 13 }, (_, i) =>
      company(
        `m${i}`,
        `Co ${String(i).padStart(2, '0')}`,
        i < 10 ? 'seed' : i < 12 ? 'pre_seed' : 'bootstrapped',
        0,
        '2026-10-01T09:00:00.000Z',
      ),
    )
    await mount('companies', undefined, undefined, {
      space: { ...spc, companies: many },
    })
    expect(rowNames()).toHaveLength(10)
    const fold = document.querySelector('[data-fold-row]')
    expect(text(fold)).toBe('3 more · Seed 2, Bootstrapped 1')
    if (!(fold instanceof HTMLElement)) throw new Error('no fold')
    await act(async () => fold.click())
    expect(rowNames()).toHaveLength(13)
    expect(document.querySelector('[data-fold-row]')).toBeNull()
  })

  it('sorts by funding stage and filters to the pipeline or the watched', async () => {
    await mount('companies')
    expect(text(buttonNamed(/Tag a company into/))).toContain(
      'Tag a company into Property ops…',
    )
    expect(rowNames()).toEqual(['Tenantry', 'Arbor', 'Corbel'])
    await act(async () => buttonNamed(/^Watching/).click())
    expect(rowNames()).toEqual(['Tenantry', 'Corbel'])
    await act(async () => buttonNamed(/^In pipeline/).click())
    expect(rowNames()).toEqual(['Arbor'])
  })

  it('shows the select box and × on hover only', async () => {
    await mount('companies')
    const box = buttonNamed(/^Select Tenantry/)
    expect(box.className).toContain('opacity-0')
    expect(box.className).toContain('group-hover:opacity-100')
    const untag = buttonNamed(/^Untag Tenantry/)
    expect(untag.className).toContain('opacity-0')
    expect(untag.className).toContain('group-hover:opacity-100')
    await act(async () => box.click())
    expect(buttonNamed(/^Select Tenantry/).className).toContain('opacity-100')
  })

  it('untags with one write and offers Undo, which re-files', async () => {
    await mount('companies')
    await act(async () => buttonNamed(/^Untag Tenantry/).click())
    // The row fades for its exit before the write goes.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
    })
    const untag = fns.get('untagFromSpace')
    expect(untag).toHaveBeenCalledTimes(1)
    expect(untag).toHaveBeenCalledWith({
      data: { entityId: 'c1', spaceId: spc.id },
    })
    const shown = toasts.shown.at(-1)
    expect(shown?.message).toBe('Tenantry untagged from Property ops')
    expect(shown?.action?.label).toBe('Undo')
    await act(async () => shown?.action?.onClick())
    expect(fns.get('tagIntoSpace')).toHaveBeenCalledWith({
      data: { entityId: 'c1', spaceId: spc.id },
    })
  })
})

describe('split: Split into a subspace, then Move here (D73)', () => {
  const LEASING = '00000000-0000-4000-8000-000000000003'
  const bar = () => document.querySelector('[data-selection-bar]')
  const boxes = () =>
    Array.from(document.querySelectorAll('button')).filter((b) =>
      (b.getAttribute('aria-label') ?? '').startsWith('Select '),
    )

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it('lands a new subspace from ··· on this Companies tab, selecting into it', async () => {
    const created = fns.get('createSpace')
    created.mockResolvedValueOnce({ id: LEASING })
    const r = await mount('notes')
    const trigger = buttonNamed(/^More for Property ops/)
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const item = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).find((el) => text(el) === 'Split into a subspace…')
    if (!(item instanceof HTMLElement)) throw new Error('no Split')
    await act(async () => item.click())
    await settle()
    const field = document.querySelector('input[aria-label="Subspace name"]')
    if (!(field instanceof HTMLInputElement)) throw new Error('no field')
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set
    await act(async () => {
      setter?.call(field, 'Leasing')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
    })
    await settle()
    expect(created).toHaveBeenCalledTimes(1)
    expect(created).toHaveBeenCalledWith({
      data: { name: 'Leasing', parentId: spc.id },
    })
    expect(r.state.location.pathname).toBe(`/spaces/${spc.id}`)
    expect(r.state.location.search).toEqual({
      tab: 'companies',
      into: LEASING,
    })
  })

  it('opens selecting: every direct filing shows its box, and only those', async () => {
    await mount('companies', undefined, undefined, { into: LEASING })
    // The rows are the space's own filings; none is inherited from a child.
    expect(boxes().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Select Tenantry',
      'Select Arbor',
      'Select Corbel',
    ])
    for (const b of boxes()) {
      expect(b.className).toContain('opacity-100')
      expect(b.className).not.toMatch(/(^| )opacity-0/)
    }
    expect(bar()).toBeNull()
  })

  it('draws the one 44px bone bar with the count and Move here, gone at zero', async () => {
    await mount('companies', undefined, undefined, { into: LEASING })
    await act(async () => buttonNamed(/^Select Tenantry/).click())
    await act(async () => buttonNamed(/^Select Corbel/).click())
    const shown = bar()
    expect(shown).not.toBeNull()
    expect(document.querySelectorAll('[data-selection-bar]')).toHaveLength(1)
    expect(shown?.className).toContain('h-11')
    expect(shown?.className).toContain('bg-bone')
    expect(text(shown)).toContain('2 selected')
    // The filter row gives way to the bar while anything is chosen.
    expect(document.querySelector('[aria-label="Show companies"]')).toBeNull()
    const verbs = Array.from(shown?.querySelectorAll('button') ?? []).filter(
      (b) => b.getAttribute('data-variant') === 'default',
    )
    expect(verbs.map((b) => text(b))).toEqual(['Move here'])
    expect(verbs[0]?.hasAttribute('disabled')).toBe(false)
    await act(async () => buttonNamed(/^Select Tenantry/).click())
    expect(text(bar())).toContain('1 selected')
    await act(async () => buttonNamed(/^Select Corbel/).click())
    expect(bar()).toBeNull()
    expect(
      document.querySelector('[aria-label="Show companies"]'),
    ).not.toBeNull()
  })

  it('moves the chosen in one call naming this space and the subspace', async () => {
    const move = fns.get('moveIntoSubspace')
    move.mockResolvedValueOnce({ moved: 2 })
    await mount('companies', undefined, undefined, { into: LEASING })
    await act(async () => buttonNamed(/^Select Tenantry/).click())
    await act(async () => buttonNamed(/^Select Corbel/).click())
    await act(async () => buttonNamed(/^Move here$/).click())
    await settle()
    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith({
      data: {
        fromSpaceId: spc.id,
        toSpaceId: LEASING,
        entityIds: ['c1', 'c3'],
      },
    })
    expect(toasts.shown.at(-1)?.message).toBe('2 companies moved to Leasing')
    expect(bar()).toBeNull()
  })

  it('waits for a subspace to be picked when the link names none', async () => {
    await mount('companies')
    await act(async () => buttonNamed(/^Select Arbor/).click())
    expect(buttonNamed(/^Move here$/).hasAttribute('disabled')).toBe(true)
  })

  it('offers no select box in a space with no subspace to move into', async () => {
    await mount('companies', undefined, undefined, {
      space: { ...spc, children: [] },
    })
    expect(boxes()).toEqual([])
  })
})

describe('the readouts helper', () => {
  it('reads three readouts, none of them a tab count', () => {
    const cells = overview.spaceReadouts(spc, '2026-10-26')
    expect(cells.map((c) => c.label)).toEqual([
      'In pipeline',
      'Last filed',
      'Funding stage',
    ])
    expect(cells[0]?.value).toBe('1 of 3')
    expect(cells[1]?.value).toBe('6 Oct')
  })

  it('leaves out a readout with nothing to show', () => {
    const empty: Space = { ...spc, companies: [], lastFiled: null }
    expect(overview.spaceReadouts(empty, '2026-10-26')).toEqual([])
    const watched: Space = {
      ...spc,
      companies: spc.companies.map((c) => ({ ...c, deals: 0 })),
    }
    expect(
      overview.spaceReadouts(watched, '2026-10-26').map((c) => c.label),
    ).toEqual(['Last filed', 'Funding stage'])
  })
})

const exa: SpaceWatching['engines'][number] = {
  integrationId: '00000000-0000-4000-8000-0000000000e1',
  name: 'Exa',
  form: {
    ok: true,
    fields: [
      {
        kind: 'string',
        key: 'criteria',
        label: 'Criteria',
        hint: null,
        required: false,
        default: null,
        minLength: null,
        maxLength: null,
        pattern: null,
        format: null,
      },
      {
        kind: 'number',
        key: 'cap',
        label: 'Cap',
        hint: null,
        required: false,
        default: 10,
        integer: true,
        minimum: 1,
        maximum: 100,
        exclusiveMinimum: null,
        exclusiveMaximum: null,
      },
    ],
  },
}

const watch = (
  id: string,
  label: string,
  over: Partial<SpaceWatching['watches'][number]> = {},
): SpaceWatching['watches'][number] => ({
  id,
  integrationId: exa.integrationId,
  engine: 'Exa',
  label,
  cadenceMinutes: null,
  lastRunAt: null,
  run: null,
  stopped: null,
  ...over,
})

const lane = (name: string) => {
  const el = document.querySelector(`section[aria-label="${name}"]`)
  if (!el) throw new Error(`no ${name} lane`)
  return el
}

const row = (watchId: string) => {
  const el = document.querySelector(`[data-watch="${watchId}"]`)
  if (!el) throw new Error(`no row ${watchId}`)
  return el
}

const runEvent = (
  watchId: string,
  jobRunId: string,
  status: 'running' | 'succeeded',
  summary: string | null,
) => ({
  jobRunId,
  queue: 'plugin.exa.watch',
  integrationId: exa.integrationId,
  entityId: spc.id,
  watchId,
  status,
  startedAt: '2026-10-10T10:00:00.000Z',
  summary,
  error: null,
})

describe('the Watching lane', () => {
  it('names the installed engines that can watch, and says nothing else, when there is no watch', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      installed: ['Exa', 'Watcher'],
    })
    const watching = lane('Watching')
    expect(
      Array.from(watching.querySelectorAll('li')).map((li) => text(li)),
    ).toEqual(['Exa', 'WWatcher'])
    expect(watching.querySelectorAll('p, button')).toHaveLength(0)
  })

  it('draws 32px rows with Run now on manual and scheduled watches, and none on a degraded engine, which says why', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
      watches: [
        watch('w1', 'Orbital fabs'),
        watch('w2', 'Space tugs', {
          cadenceMinutes: 1440,
          lastRunAt: '2026-10-09T08:00:00.000Z',
        }),
        watch('w3', 'Launch brokers', { stopped: 'Exa key removed' }),
      ],
    })
    expect(row('w1').className).toContain('min-h-11')
    expect(text(row('w1'))).toContain('Exa · Orbital fabs')
    expect(text(row('w1'))).toContain('manual · —')
    expect(text(row('w2'))).toContain('daily · 9 Oct')
    expect(row('w1').querySelector('button[aria-label^="Run now"]')).not.toBe(
      null,
    )
    expect(row('w2').querySelector('button[aria-label^="Run now"]')).not.toBe(
      null,
    )
    expect(row('w3').querySelector('button')).toBe(null)
    expect(text(row('w3').querySelector('[data-stopped]'))).toBe(
      'Exa key removed',
    )
    expect(row('w3').querySelector('.opacity-40')).not.toBe(null)
    expect(text(row('w1').querySelector('button'))).toBe('Run now')
    const head = lane('Watching').querySelector('h2')
    expect(head?.className).toContain('text-graphite')
    expect(text(head?.parentElement ?? null)).toBe('Watching+')
  })

  it('settles from job_run on open and streams a run: running, then its tally', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      watches: [
        watch('w1', 'Orbital fabs'),
        watch('w2', 'Space tugs', {
          run: {
            jobRunId: 'r0',
            queue: 'plugin.exa.watch',
            status: 'succeeded',
            startedAt: '2026-10-09T08:00:00.000Z',
            summary: '3 found · 2 cards',
            error: null,
          },
        }),
      ],
    })
    // The loader's latest run, before the stream says anything.
    expect(text(row('w2').querySelector('[data-cell]'))).toBe(
      '3 found · 2 cards',
    )
    expect(row('w1').querySelector('[data-cell]')).toBe(null)
    const stream = FakeEventSource.opened.at(0)
    expect(stream?.url).toBe(`/api/job-status/${spc.id}`)
    await act(async () => {
      stream?.emit('init', { rows: [] })
      stream?.emit('status', runEvent('w1', 'r1', 'running', null))
    })
    expect(text(row('w1').querySelector('[data-cell]'))).toBe('running')
    expect(text(row('w2').querySelector('[data-cell]'))).toBe(
      '3 found · 2 cards',
    )
    await act(async () => {
      stream?.emit(
        'status',
        runEvent('w1', 'r1', 'succeeded', '7 found · 6 cards'),
      )
    })
    expect(text(row('w1').querySelector('[data-cell]'))).toBe(
      '7 found · 6 cards',
    )
    expect(text(row('w1'))).toContain('manual · 10 Oct')
  })

  it('sends Run now and reads queued until the run arrives', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      watches: [watch('w1', 'Orbital fabs')],
    })
    const run = fns.get('runWatchNow')
    run.mockResolvedValueOnce({
      status: 'queued',
      queue: 'plugin.exa.watch',
      jobId: 'j1',
    })
    await act(async () => buttonNamed(/^Run now: Orbital fabs/).click())
    expect(run).toHaveBeenCalledWith({ data: { watchId: 'w1' } })
    expect(text(row('w1').querySelector('[data-cell]'))).toBe('queued')
    await act(async () => {
      FakeEventSource.opened
        .at(0)
        ?.emit('status', runEvent('w1', 'r1', 'running', null))
    })
    expect(text(row('w1').querySelector('[data-cell]'))).toBe('running')
  })
})

describe('Add watch', () => {
  it('opens on the engine with How often on Manual, and saves a manual watch the lane shows at once', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
    })
    const add = fns.get('addSpaceWatch')
    add.mockResolvedValueOnce({ id: 'w-new' })
    await act(async () => buttonNamed(/^Add watch$/).click())
    const dialog = document.querySelector('[role="dialog"]')
    expect(text(dialog?.querySelector('h2') ?? null)).toBe('Add watch')
    const labels = Array.from(dialog?.querySelectorAll('label') ?? []).map(
      (l) => text(l),
    )
    expect(labels).toEqual(['Engine', 'Look for', 'How often', 'At most'])
    expect(text(dialog?.querySelector('[aria-label="Engine"]') ?? null)).toBe(
      'Exa',
    )
    expect(
      text(dialog?.querySelector('[aria-label="How often"]') ?? null),
    ).toBe('Manual')
    expect(text(dialog)).toContain('per run')
    // What the server holds once the row is written; drawn only on reload.
    served.current = { ...served.current, watches: [watch('w-new', 'Exa')] }
    expect(document.querySelector('[data-watch="w-new"]')).toBe(null)
    await act(async () => buttonNamed(/^Save watch/).click())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(add).toHaveBeenCalledWith({
      data: {
        spaceId: spc.id,
        integrationId: exa.integrationId,
        values: { criteria: '', cap: '10' },
        cadenceMinutes: null,
      },
    })
    expect(text(row('w-new'))).toContain('manual')
  })

  it('is absent until an engine is installed', async () => {
    await mount('notes')
    expect(() => buttonNamed(/^Add watch$/)).toThrow()
  })

  it('is absent while no installed engine is enabled', async () => {
    await mount('notes', undefined, { ...noWatches, installed: ['Exa'] })
    expect(() => buttonNamed(/^Add watch$/)).toThrow()
  })

  it('is the one Watching + row with no watch, never a head button', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
    })
    const add = buttonNamed(/^Add watch$/)
    expect(add.closest('section')?.getAttribute('aria-label')).toBe('Watching')
    expect(add.hasAttribute('data-empty-row')).toBe(true)
    expect(text(add)).toBe('Watching+')
    expect(header().querySelector('[aria-label="Add watch"]')).toBeNull()
  })

  it('is the Watching head’s + once a watch exists', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
      watches: [watch('w1', 'Orbital fabs')],
    })
    const add = buttonNamed(/^Add to Watching$/)
    expect(text(add)).toBe('+')
    await act(async () => add.click())
    expect(text(document.querySelector('[role="dialog"] h2'))).toBe('Add watch')
  })
})

/** A feed as the Sources table reads it. */
function feedSource(
  id: string,
  name: string,
  over: Partial<FeedSource> = {},
): FeedSource {
  return {
    id,
    name,
    url: `https://${id}.example/feed`,
    siteUrl: null,
    logoSha: null,
    logoUrl: null,
    state: 'ok',
    lastFetchedAt: null,
    lastSuccessAt: null,
    lastError: null,
    spaces: [],
    headlineCount: 12,
    newestAt: null,
    createdAt: '2026-10-01T09:00:00.000Z',
    ...over,
  }
}

describe("What's moving", () => {
  const signal = (
    id: string,
    recordName: string,
    observedAt: string,
    via: { id: string; name: string } | null,
  ): SpaceWatching['moving'][number] => ({
    kind: 'signal',
    signal: {
      id,
      recordId: `rec-${id}`,
      recordName,
      recordKind: 'company',
      via,
      source: 'Exa',
      title: `${recordName} raised`,
      kind: 'funding',
      url: 'https://www.example.com/news',
      refs: [],
      observedAt,
    },
  })

  const headline = (
    id: string,
    title: string,
    publishedAt: string,
    summary: string | null = null,
  ): SpaceWatching['moving'][number] => ({
    kind: 'headline',
    headline: {
      id,
      feedId: 'feed-1',
      feedName: 'SpaceNews',
      title,
      summary,
      url: `https://spacenews.example/${id}`,
      publishedAt,
    },
  })

  /** A row's day lane, title and second line, as printed. */
  const lines = (li: Element | null) => ({
    day: text(li?.querySelector('time') ?? null),
    title: text(li?.querySelector('time + div > :first-child') ?? null),
    sub: text(li?.querySelector('[data-moving-sub]') ?? null),
  })

  it('reads a headline over its source, opens it in a new tab, and links Headlines › to Feeds on the space', async () => {
    await mount('overview', undefined, {
      ...noWatches,
      feeds: [feedSource('feed-1', 'SpaceNews')],
      moving: [
        headline('h1', 'Skyroot static-fires its third stage', CLOCK_NOW),
        signal('s1', 'Varda', '2026-10-10T09:00:00.000Z', null),
      ],
    })
    const moving = lane("What's moving")
    const story = moving.querySelector('[data-headline="h1"]')
    const link = story?.querySelector('a')
    expect(text(link ?? null)).toBe('Skyroot static-fires its third stage')
    expect(link?.getAttribute('href')).toBe('https://spacenews.example/h1')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noreferrer')
    expect(
      moving.querySelectorAll('li').item(1).hasAttribute('data-signal'),
    ).toBe(true)
    // The way to Feeds is in the foot, not the band, and nothing folds.
    const foot = moving.querySelector('[data-moving-foot]')
    const feeds = Array.from(foot?.querySelectorAll('a') ?? []).find(
      (a) => text(a) === 'Headlines ›',
    )
    expect(feeds?.getAttribute('href')).toBe(`/feeds?space=${spc.id}`)
    expect(text(moving.querySelector('[data-band]'))).not.toContain('›')
    expect(foot?.querySelector('button')).toBeNull()
  })

  it('has no foot when nothing folds and no feed is tagged to the space', async () => {
    await mount('overview', undefined, {
      ...noWatches,
      moving: [signal('s1', 'Varda', '2026-10-10T09:00:00.000Z', null)],
    })
    const moving = lane("What's moving")
    expect(text(moving)).not.toContain('Headlines ›')
    expect(moving.querySelector('[data-moving-foot]')).toBeNull()
  })

  it('prints a headline on two lines under its day: the title, then the source and the summary', async () => {
    await mount('overview', undefined, {
      ...noWatches,
      feeds: [feedSource('feed-1', 'SpaceNews')],
      moving: [
        headline(
          'h1',
          'Skyroot static-fires the Vikram-1 third stage',
          '2026-10-16T09:00:00.000Z',
          'The stage burned for its full duration at Sriharikota.',
        ),
        headline(
          'h2',
          'IN-SPACe clears three licences',
          '2026-10-15T09:00:00.000Z',
        ),
      ],
    })
    const moving = lane("What's moving")
    expect(lines(moving.querySelector('[data-headline="h1"]'))).toEqual({
      day: '16 Oct',
      title: 'Skyroot static-fires the Vikram-1 third stage',
      sub: 'SpaceNews · The stage burned for its full duration at Sriharikota.',
    })
    // With no summary the second line is the source alone.
    expect(lines(moving.querySelector('[data-headline="h2"]'))).toEqual({
      day: '15 Oct',
      title: 'IN-SPACe clears three licences',
      sub: 'SpaceNews',
    })
    expect(
      moving
        .querySelector('[data-headline="h1"] time')
        ?.getAttribute('dateTime'),
    ).toBe('2026-10-16T09:00:00.000Z')
  })

  it('prints a signal on the same two lines: its title, then the record, the subspace and its source', async () => {
    const leasing = { id: spc.children[0].id, name: 'Leasing' }
    await mount('overview', undefined, {
      ...noWatches,
      moving: [
        signal('s1', 'Varda', '2026-10-10T09:00:00.000Z', leasing),
        signal('s2', 'Tenantry', '2026-10-09T09:00:00.000Z', null),
      ],
    })
    const moving = lane("What's moving")
    expect(lines(moving.querySelector('[data-signal="s1"]'))).toEqual({
      day: '10 Oct',
      title: 'Varda raised',
      sub: 'Varda · in Leasing · via Exa',
    })
    expect(lines(moving.querySelector('[data-signal="s2"]'))).toEqual({
      day: '9 Oct',
      title: 'Tenantry raised',
      sub: 'Tenantry · via Exa',
    })
    expect(moving.closest('aside')).toBeNull()
  })

  it('shows four rows and unfolds the rest in place from `n more`', async () => {
    await mount('overview', undefined, {
      ...noWatches,
      feeds: [feedSource('feed-1', 'SpaceNews')],
      moving: [
        headline('h1', 'Skyroot fires', '2026-10-11T09:00:00.000Z'),
        signal('s1', 'Varda', '2026-10-10T09:00:00.000Z', null),
        signal('s2', 'Varda', '2026-10-09T09:00:00.000Z', null),
        signal('s3', 'Tenantry', '2026-10-08T09:00:00.000Z', null),
        headline('h2', 'Agnikul pad', '2026-10-07T09:00:00.000Z'),
        signal('s4', 'Arbor', '2026-10-06T09:00:00.000Z', null),
      ],
    })
    const moving = lane("What's moving")
    const rows = () =>
      Array.from(moving.querySelectorAll('li')).map(
        (li) =>
          li.getAttribute('data-signal') ?? li.getAttribute('data-headline'),
      )
    expect(rows()).toEqual(['h1', 's1', 's2', 's3'])
    const more = buttonNamed(/^2 more$/)
    expect(more.closest('[data-moving-foot]')).not.toBeNull()
    expect(more.getAttribute('aria-expanded')).toBe('false')
    await act(async () => more.click())
    expect(rows()).toEqual(['h1', 's1', 's2', 's3', 'h2', 's4'])
    const fewer = buttonNamed(/^Fewer$/)
    expect(fewer.getAttribute('aria-expanded')).toBe('true')
    await act(async () => fewer.click())
    expect(rows()).toEqual(['h1', 's1', 's2', 's3'])
  })
})

describe('feeds in the Watching lane', () => {
  const ORBIT = feedSource('feed-2', 'Orbit Notes', {
    url: 'https://orbitnotes.example/feed',
    state: 'failing',
    lastSuccessAt: '2026-10-23T09:00:00.000Z',
    lastError: 'The site answered 404',
    spaces: [{ id: spc.id, name: spc.name }],
  })

  it('lists each feed after the watches, `feed · 10:12`, with no Run now', async () => {
    const newest = new Date(2026, 9, 26, 10, 12).toISOString()
    await mount('notes', undefined, {
      ...noWatches,
      engines: [exa],
      installed: ['Exa'],
      watches: [watch('w1', 'Orbital fabs')],
      feeds: [feedSource('feed-1', 'SpaceNews', { newestAt: newest })],
    })
    const watching = lane('Watching')
    const rows = Array.from(watching.querySelectorAll('li'))
    expect(rows.at(0)?.getAttribute('data-watch')).toBe('w1')
    const feed = rows.at(1) ?? null
    expect(feed?.querySelector('[data-feed="feed-1"]')).not.toBeNull()
    expect(text(feed)).toBe('SpaceNewsfeed · 10:12')
    expect(feed?.querySelector('button')).toBeNull()
  })

  it('draws the lane for a feed alone, with no watch and no engine', async () => {
    await mount('notes', undefined, {
      ...noWatches,
      feeds: [feedSource('feed-1', 'SpaceNews')],
    })
    expect(text(lane('Watching'))).toContain('SpaceNews')
    expect(text(lane('Watching'))).toContain('feed · —')
  })

  it("reads a failing feed as Couldn't fetch; Fix › opens the fix window, and saving it settles the row", async () => {
    fns
      .get('listSpaces')
      .mockResolvedValueOnce([
        { id: spc.id, name: spc.name, parentId: null, companies: 0 },
      ])
    const fixed: SpaceWatching = {
      ...noWatches,
      feeds: [
        {
          ...ORBIT,
          url: 'https://orbitnotes.example/rss',
          state: 'ok',
          lastError: null,
          newestAt: new Date(2026, 9, 26, 9, 40).toISOString(),
        },
      ],
    }
    fns.get('editFeed').mockResolvedValueOnce(fixed.feeds[0])
    await mount('notes', undefined, { ...noWatches, feeds: [ORBIT] })
    const watching = lane('Watching')
    expect(text(watching)).toContain('Couldn’t fetch')
    await act(async () => buttonNamed(/^Fix Orbit Notes$/).click())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const dialog = document.querySelector('[role="dialog"]')
    expect(text(dialog?.querySelector('h2') ?? null)).toBe('Orbit Notes')
    expect(text(dialog?.querySelector('[data-feed-notice]') ?? null)).toContain(
      'the feed has likely moved',
    )
    const url = dialog?.querySelector('input.mono')
    if (!(url instanceof HTMLInputElement)) throw new Error('no Feed URL')
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set
    await act(async () => {
      setter?.call(url, 'https://orbitnotes.example/rss')
      url.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // What the server holds once the save lands.
    served.current = fixed
    await act(async () => {
      url.form?.requestSubmit()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(fns.get('editFeed')).toHaveBeenCalledWith({
      data: { id: ORBIT.id, address: 'https://orbitnotes.example/rss' },
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(text(lane('Watching'))).not.toContain('Couldn’t fetch')
    expect(text(lane('Watching'))).toContain('feed · 09:40')
  })
})

describe('Find companies', () => {
  it('opens Ask docked with the web in scope and the question prefilled from the criteria', async () => {
    const { forgetWebSources } = await import('#/lib/ask/web-sources')
    const { readDock } = await import('#/lib/ask/dock-store')
    forgetWebSources()
    fns
      .get('askWebSources')
      .mockResolvedValue([{ integrationId: 'i', pluginId: 'exa', name: 'Exa' }])
    await mount('notes', undefined, undefined, {
      space: { ...spc, criteria: 'Software for landlords in India.' },
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await chooseFromMenu('Find companies')
    const dock = readDock()
    expect(dock.open).toBe(true)
    expect(dock.web).toBe(true)
    expect(dock.draft).toBe(
      'Find companies that match: Software for landlords in India.',
    )
    forgetWebSources()
    fns.get('askWebSources').mockResolvedValue([])
  })
})

/** Open the head's ··· and choose one item, as a keyboard user would. */
async function chooseFromMenu(item: string) {
  const trigger = buttonNamed(/^More for /)
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const hit = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
    (el) => text(el) === item,
  )
  if (!(hit instanceof HTMLElement)) throw new Error(`no ${item}`)
  await act(async () => hit.click())
  // The menu's focus scope lets go on a later tick; the field opens after.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

/** Type into whatever holds focus, the way a keystroke would land. */
async function typeIntoFocus(value: string) {
  const el = document.activeElement
  if (!(el instanceof HTMLInputElement)) {
    throw new Error(`focus is on ${el?.tagName ?? 'nothing'}, not a field`)
  }
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set
  await act(async () => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return el
}

async function press(el: Element, key: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

describe('Rename from ···', () => {
  const field = () => header().querySelector('input[aria-label="Space name"]')

  it('lands focus in a boxed field with ↵ save its one printed key', async () => {
    await mount('notes')
    await chooseFromMenu('Rename')
    const input = field()
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    expect(input?.className).toContain('border-hairline')
    // On the head's line: the 28px box inside the 48px bar.
    expect(input?.className).toContain('h-7')
    expect(text(input?.nextElementSibling ?? null)).toBe('↵ save')
    expect(text(header())).not.toContain('esc')
  })

  it('holds what is typed, and Escape restores the name without a write', async () => {
    await mount('notes')
    await chooseFromMenu('Rename')
    const input = await typeIntoFocus('Property operations')
    expect(input.value).toBe('Property operations')
    await press(input, 'Escape')
    expect(field()).toBeNull()
    expect(text(header().querySelector('h1'))).toBe('Property ops')
    expect(fns.get('renameSpace')).not.toHaveBeenCalled()
  })

  it('saves on Enter, once', async () => {
    await mount('notes')
    await chooseFromMenu('Rename')
    const input = await typeIntoFocus('Property operations')
    await press(input, 'Enter')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const rename = fns.get('renameSpace')
    expect(rename).toHaveBeenCalledTimes(1)
    expect(rename).toHaveBeenCalledWith({
      data: { id: spc.id, name: 'Property operations' },
    })
    expect(field()).toBeNull()
  })
})

describe('Map', () => {
  it('ends on + Subspace, with or without subspaces', async () => {
    await mount('notes', undefined, undefined, {
      space: { ...spc, children: [] },
    })
    const add = buttonNamed(/^Subspace$/)
    expect(add.querySelector('svg')).not.toBeNull()
    expect(document.body.textContent).not.toMatch(/Break it down/)
  })
})

describe('an archived space', () => {
  const archivedSpc: Space = {
    ...spc,
    archive: { on: '2026-10-08T09:00:00.000Z', spaces: 1, filings: 4 },
  }

  it('says watches are paused in a notice card on the ground', async () => {
    await mount('notes', undefined, undefined, { space: archivedSpc })
    const notice = document.querySelector('[role="status"]')
    expect(text(notice?.querySelector('p') ?? null).replace(/\s+/g, ' ')).toBe(
      'Archived · out of the tree and the picker · 4 filings kept · watches paused',
    )
    expect(notice?.className).toContain('card')
    expect(notice?.className).not.toContain('shadow-solid')
    expect(text(notice)).toContain('Restore')
  })

  it('draws its Notes rows graphite, filed and mentions alike', async () => {
    await mount('notes', undefined, undefined, { space: archivedSpc })
    expect(document.querySelector('h3')?.className).toContain('text-graphite')
    const mention = Array.from(
      document.querySelectorAll('a[href^="/notes/"]'),
    ).find((a) => text(a).startsWith('Market map'))
    expect(mention?.querySelector('.flex-1')?.className ?? '').toContain(
      'text-graphite',
    )
  })

  it('dims under an archived ancestor too', async () => {
    await mount('notes', undefined, undefined, {
      space: { ...spc, archivedUnder: { id: 'p', name: 'Proptech' } },
    })
    expect(document.querySelector('h3')?.className).toContain('text-graphite')
  })
})

/** Any element under a memory router, for the pieces drawn off the page. */
async function mountNode(node: React.ReactNode) {
  const { RouterProvider, createMemoryHistory, createRootRoute, createRouter } =
    router
  const r = createRouter({
    routeTree: createRootRoute({ component: () => node }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await act(async () => {
    await r.load()
    root.render(
      <ClockProvider now={CLOCK_NOW}>
        <RouterProvider router={r} />
      </ClockProvider>,
    )
  })
}

describe("an archived space's filings elsewhere", () => {
  it("dims the row in a record's Spaces section, with no untag", async () => {
    await mountNode(
      <railRow.SpaceRailRow
        space={{ id: 'b', name: 'Harbour', archived: true }}
        onRemove={() => {}}
      />,
    )
    const link = document.querySelector('a[href="/spaces/b"]')
    expect(link?.className).toContain('text-graphite')
    expect(text(link?.parentElement ?? null)).toContain('archived')
    expect(document.querySelector('button[aria-label^="Remove"]')).toBeNull()
  })
})
