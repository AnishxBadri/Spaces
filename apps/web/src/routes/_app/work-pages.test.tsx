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
import type * as QueryModule from '@tanstack/react-query'
import type * as RouterModule from '@tanstack/react-router'
import type { AnyRoute } from '@tanstack/react-router'
import { ClockProvider } from '#/components/clock'

/**
 * The heads and bands of the work pages — Tasks, Notes, Meetings, Mandate
 * and Review — each mounted under a memory router whose ids mirror the
 * app's (`_app` → the page), on fixture data:
 * - Tasks: the title and `+ New task`, `Open n · Done` with `Mine · Everyone`,
 *   the urgency bands and the two rows, the row `···`, an older `?record=`
 *   reading as `about`, and a tab with nothing in it.
 * - Notes: the tabs and their counts, the date bands, a row's sheet and
 *   lanes, the foot, and the rows scrolling inside the folder.
 * - Meetings: the tab bar counted by the server, not by the rows sent.
 * - Mandate: the meta and the save state, sans labels, the geography field.
 * - Review: the title and Scan alone, the lane tabs, Dismiss never Reject.
 */

const fns = vi.hoisted(() => ({
  listTasks: vi.fn(),
  listMeetings: vi.fn(),
  listTemplates: vi.fn(async () => []),
  listUsers: vi.fn(async () => []),
}))

vi.mock('#/lib/server-fns', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...fns,
}))

vi.mock('#/components/editor/note-editor', () => ({
  NoteEditor: () => null,
  deriveMarkdown: () => '',
  extractMentionIds: () => [],
}))

vi.mock('sonner', () => ({
  toast: Object.assign(() => undefined, {
    error: () => undefined,
    success: () => undefined,
    message: () => undefined,
  }),
}))

vi.setConfig({ hookTimeout: 90_000 })

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let router: typeof RouterModule
let query: typeof QueryModule
const routes = new Map<string, { Route: AnyRoute }>()

beforeAll(async () => {
  for (const key of [
    'window',
    'document',
    'navigator',
    'localStorage',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Element',
    'Node',
    'NodeFilter',
    'SVGElement',
    'ShadowRoot',
    'DocumentFragment',
    'Event',
    'CustomEvent',
    'MouseEvent',
    'KeyboardEvent',
    'PointerEvent',
    'FocusEvent',
    'MutationObserver',
    'ResizeObserver',
    'DOMRect',
  ] as const)
    vi.stubGlobal(key, win[key])
  vi.stubGlobal('self', win)
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame.bind(win))
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame.bind(win))
  vi.stubGlobal('scrollTo', () => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  router = await import('@tanstack/react-router')
  query = await import('@tanstack/react-query')
  routes.set('tasks', await import('#/routes/_app/tasks'))
  routes.set('notes', await import('#/routes/_app/notes'))
  routes.set('meetings', await import('#/routes/_app/meetings'))
  routes.set('mandate', await import('#/routes/_app/mandate'))
  routes.set('review', await import('#/routes/_app/review'))
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockClear()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  await new Promise((resolve) => setTimeout(resolve, 0))
  document.body.replaceChildren()
})

/** Thu 15 Oct 2026, mid-morning. */
const NOW = '2026-10-15T09:00:00.000Z'
const ME = { id: 'u-me', name: 'Anish Badri' }

/**
 * Mount one page. `loader` replaces the route's own when given; without it
 * the route's search, deps and loader run against the mocked server fns.
 */
async function mount(path: string, url: string, loader?: () => unknown) {
  const {
    Outlet,
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
  } = router
  const mod = routes.get(path)
  if (mod === undefined) throw new Error(`no page ${path}`)
  const options = mod.Route.options
  const rootRoute = createRootRoute()
  const app = createRoute({
    getParentRoute: () => rootRoute,
    id: '_app',
    beforeLoad: () => ({ session: { user: ME } }),
    component: () => <Outlet />,
  })
  const route = createRoute({
    getParentRoute: () => app,
    path,
    ...(options.component === undefined
      ? {}
      : { component: options.component }),
    ...(options.validateSearch === undefined
      ? {}
      : { validateSearch: options.validateSearch }),
    ...(loader !== undefined
      ? { loader }
      : options.loaderDeps === undefined || options.loader === undefined
        ? {}
        : { loaderDeps: options.loaderDeps, loader: options.loader }),
  })
  const r = createRouter({
    routeTree: rootRoute.addChildren([app.addChildren([route])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  })
  // Meetings reads its list through the query cache.
  const client = new query.QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await act(async () => {
    await r.load()
    root.render(
      <query.QueryClientProvider client={client}>
        <ClockProvider now={NOW}>
          <RouterProvider router={r} />
        </ClockProvider>
      </query.QueryClientProvider>,
    )
  })
}

/** Turn the event loop inside `act` until `done` holds, or fail naming `what`. */
async function until(what: string, done: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (done()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }
  throw new Error(`never ${what}`)
}

const title = () => document.querySelector('h1')?.textContent
const text = (selector: string) =>
  Array.from(document.querySelectorAll(selector)).map((el) =>
    el.textContent.trim(),
  )
/** The head's controls in order, each by its text or else its name. */
const head = () =>
  Array.from(document.querySelectorAll('[data-head-actions] > *')).map(
    (el) => el.getAttribute('aria-label') ?? el.textContent.trim(),
  )
const headMeta = () =>
  document.querySelector('header .mono.text-label')?.textContent ?? null

async function menuItems(label: string): Promise<Array<string>> {
  const trigger = document.querySelector(`button[aria-label="${label}"]`)
  if (!(trigger instanceof HTMLElement)) throw new Error(`no ${label}`)
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
  })
  await until(
    'the menu',
    () => document.querySelector('[role="menu"]') !== null,
  )
  return Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) =>
    el.textContent.trim(),
  )
}

// ---------------------------------------------------------------------------

const FLENT = {
  id: '00000000-0000-4000-8000-0000000000c1',
  name: 'Flent',
  kind: 'company',
  objectSlug: null,
}

const aTask = (over: Record<string, unknown>) => ({
  id: crypto.randomUUID(),
  content: 'A task',
  dueDate: null,
  assigneeId: ME.id,
  assigneeName: ME.name,
  doneAt: null,
  createdAt: '2026-10-01T09:00:00.000Z',
  entities: [],
  ...over,
})

const TASKS = {
  tab: 'open',
  widened: false,
  rows: [
    aTask({
      content: 'Chase the data room',
      dueDate: '2026-10-13',
      entities: [FLENT],
    }),
    aTask({ content: 'Send the memo', dueDate: '2026-10-15' }),
    aTask({
      content: 'Re-mark',
      dueDate: '2026-10-17',
      assigneeId: 'u-kavya',
      assigneeName: 'Kavya Iyer',
    }),
    aTask({ content: 'Revisit', dueDate: '2026-11-20' }),
  ],
  nextCursor: null,
  openCount: 4,
  shown: 4,
  total: 4,
  any: true,
  team: true,
  about: null,
  named: { assignedTo: null, madeBy: null },
  focus: null,
}

describe('Tasks', () => {
  it('is the title and + New task, Open n · Done with Mine · Everyone, the urgency bands, and due-now rows written large', async () => {
    fns.listTasks.mockResolvedValue(TASKS)
    await mount('tasks', '/tasks')
    await until(
      'the rows',
      () => document.querySelector('[data-task-row]') !== null,
    )
    expect(title()).toBe('Tasks')
    expect(headMeta()).toBeNull()
    expect(head()).toEqual(['New task'])
    // Mine is the default, and the read asks for it.
    expect(fns.listTasks).toHaveBeenCalledWith({
      data: { tab: 'open', whose: 'mine', today: '2026-10-15' },
    })
    expect(
      Array.from(document.querySelectorAll('[role="tab"]')).map(
        (el) => el.textContent,
      ),
    ).toEqual(['Open4', 'Done'])
    expect(
      document.querySelector('[role="radio"][aria-checked="true"]')
        ?.textContent,
    ).toBe('Mine')
    // The ledger is the folder's body, the page's one hairline frame.
    expect(
      document.querySelector('[data-page-body] > [data-folder]'),
    ).not.toBeNull()
    expect(text('[data-band] h3')).toEqual([
      'Overdue',
      'Today',
      'This week',
      'November',
    ])
    expect(
      document.querySelector('[data-band] h3 .text-destructive')?.textContent,
    ).toBe('Overdue')
    const rows = Array.from(document.querySelectorAll('[data-task-row]'))
    expect(rows.map((r) => r.getAttribute('data-task-row'))).toEqual([
      'tall',
      'tall',
      'small',
      'small',
    ])
    expect(rows[0]?.textContent).toContain('Flent')
    expect(rows[0]?.textContent).toContain('2d late')
    // The viewer's own name is never printed; another member's is.
    expect(rows[0]?.textContent).not.toContain(ME.name)
    expect(rows[2]?.textContent).toContain('Kavya Iyer')
    expect(rows[2]?.textContent).toContain('Sat 17 Oct')
    expect(rows[3]?.textContent).toContain('20 Nov')
    // No composer row: the head's button and `T` make a task.
    expect(document.body.textContent).not.toContain('+New taskT')
    expect(document.querySelector('[data-table-foot]')?.textContent).toBe(
      '4 tasks',
    )
  })

  it('a row’s ··· opens its records, moves, copies, and deletes last', async () => {
    fns.listTasks.mockResolvedValue(TASKS)
    await mount('tasks', '/tasks')
    await until(
      'the rows',
      () => document.querySelector('[data-task-row]') !== null,
    )
    expect(await menuItems('More for Chase the data room')).toEqual([
      'Open Flent',
      'Move toTue 13 Oct ›',
      'Copy link',
      'Delete…',
    ])
  })

  it('reads an older `?record=` as `about`: Everyone, and the record as a chip', async () => {
    fns.listTasks.mockResolvedValue({
      ...TASKS,
      rows: TASKS.rows.slice(0, 1),
      openCount: 1,
      about: { id: FLENT.id, name: 'Flent', kind: 'company' },
    })
    await mount('tasks', `/tasks?record=${FLENT.id}`)
    await until('the chip', () =>
      Boolean(
        document
          .querySelector('[data-applied-filter="about"]')
          ?.textContent.includes('About Flent'),
      ),
    )
    expect(fns.listTasks).toHaveBeenCalledWith({
      data: {
        tab: 'open',
        whose: 'everyone',
        today: '2026-10-15',
        about: FLENT.id,
      },
    })
    expect(
      document.querySelector('[role="radio"][aria-checked="true"]')
        ?.textContent,
    ).toBe('Everyone')
  })

  it('a tab that matches nothing is one line and `Show done`, the tabs kept', async () => {
    fns.listTasks.mockResolvedValue({ ...TASKS, rows: [], openCount: 0 })
    await mount('tasks', '/tasks')
    await until('the line', () =>
      Boolean(document.body.textContent.includes('No open tasks')),
    )
    expect(document.body.textContent).toContain('Show done')
    expect(document.querySelectorAll('[role="tab"]')).toHaveLength(2)
    expect(document.querySelector('[data-band]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------

const aNote = (
  i: number,
  updatedAt: string,
  more: Partial<{
    kind: 'note' | 'memo'
    writeUp: boolean
    via: { tool: string; author: string } | null
    pendingItems: ReadonlyArray<string>
    filed: Array<{
      id: string
      name: string
      kind: 'record' | 'space'
      entityKind: string
    }>
    person: string | null
    firstLine: string
  }> = {},
) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  title: `Note ${i}`,
  kind: 'note',
  firstLine: 'Body',
  updatedAt,
  createdAt: updatedAt,
  author: { id: 'notes-author', name: 'Anish Badri' },
  writeUp: false,
  via: null,
  pendingItems: [],
  filed: [],
  person: null,
  starredAt: null,
  ...more,
})

const filing = (name: string) => ({
  id: name,
  name,
  kind: 'record' as const,
  entityKind: 'company',
})

describe('Notes', () => {
  it('is one folder of kind tabs over date bands, the rows scrolling inside it', async () => {
    const rows = [
      aNote(1, '2026-10-14T10:00:00.000Z', { kind: 'memo' }),
      aNote(2, '2026-10-13T10:00:00.000Z', {
        writeUp: true,
        via: { tool: 'Granola', author: 'Anish Badri' },
        pendingItems: ['item-1', 'item-2'],
      }),
      aNote(3, '2026-10-08T10:00:00.000Z'),
      aNote(4, '2026-09-01T10:00:00.000Z'),
    ]
    await mount('notes', '/notes', () => ({
      rows,
      counts: { all: 4, memos: 1, 'write-ups': 0 },
      named: { under: null, by: null },
    }))
    await until('the head', () => title() === 'Notes')
    expect(headMeta()).toBeNull()
    expect(head()).toEqual(['New note'])
    const split = document.querySelector('[data-split-new]')
    expect(
      split?.querySelector('[data-split-new-menu]')?.getAttribute('aria-label'),
    ).toBe('New note from a template')
    // Three tabs, counted; one with nothing in it is dimmed, uncounted.
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
    expect(tabs.map((t) => t.textContent)).toEqual([
      'All4',
      'Memos1',
      'Write-ups',
    ])
    expect(tabs.at(2)?.hasAttribute('data-empty')).toBe(true)
    // One folder, the page a fixed pane whose rows scroll inside it.
    expect(document.querySelectorAll('[data-card]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-folder]')).toHaveLength(1)
    expect(
      document
        .querySelector('[data-list-page]')
        ?.getAttribute('data-list-page'),
    ).toBe('true')
    const ledger = document.querySelector('[data-notes-ledger]')
    expect(ledger?.className.split(' ')).toEqual(
      expect.arrayContaining(['md:overflow-y-auto', 'md:min-h-0']),
    )
    // Nothing starred: the tray holds the four most recent, then the bands
    // by the day last edited, no counts; each date band sticks under the bar.
    expect(text('[data-band] h3')).toEqual([
      'Recent',
      'This week',
      'Last week',
      'September',
    ])
    expect(document.querySelectorAll('[data-note-leaf]')).toHaveLength(4)
    expect(document.querySelector('[data-band] .tabular')).toBeNull()
    expect(
      document.querySelector('[data-notes-band] [data-band]')?.className,
    ).toContain('md:sticky')
    // Each kind its own sheet; a write-up holds its recorder's logo.
    expect(
      Array.from(document.querySelectorAll('[data-note-sheet]')).map((el) =>
        el.getAttribute('data-note-sheet'),
      ),
    ).toEqual(['memo', 'write-up', 'note', 'note'])
    expect(
      document
        .querySelector('[data-note-sheet="write-up"] [data-provider-mark]')
        ?.getAttribute('data-provider-mark'),
    ).toBe('granola')
    expect(text('[data-note-pending]')).toEqual(['2 action items'])
    // Every row links to its note's page; the foot is the count.
    expect(document.querySelectorAll('[data-note-row] a')).toHaveLength(4)
    expect(document.querySelector('[data-table-foot]')?.textContent).toBe(
      '4 notes',
    )
  })

  it('reads where a row is filed, its person only when that is news, and its day', async () => {
    await mount('notes', '/notes', () => ({
      rows: [
        aNote(1, '2025-10-04T10:00:00.000Z', {
          filed: [filing('Keyhold'), filing('Flent'), filing('Exponent')],
          person: 'Dev Shah',
        }),
        aNote(2, '2025-10-03T10:00:00.000Z', { person: 'Only you' }),
        aNote(3, '2025-10-02T10:00:00.000Z', { filed: [filing('Flent')] }),
      ],
      counts: { all: 3, memos: 0, 'write-ups': 0 },
      named: { under: null, by: null },
    }))
    await until('the rows', () =>
      Boolean(document.querySelector('[data-note-row]')),
    )
    expect(text('[data-note-filed]')).toEqual(['Keyhold+2', 'Unfiled', 'Flent'])
    expect(text('[data-note-person]')).toEqual(['Dev Shah', 'Only you', ''])
    expect(text('[data-note-line]')).toEqual(['Body', 'Body', 'Body'])
    // A day from another year holds one line on its lane.
    const day = document.querySelector('[data-note-row] time')
    expect(day?.textContent).toBe('4 Oct 2025')
    expect(day?.className.split(' ')).toEqual(
      expect.arrayContaining(['whitespace-nowrap', 'text-right']),
    )
  })
})

// ---------------------------------------------------------------------------

describe('Meetings', () => {
  it('carries the server’s counts on the tab bar', async () => {
    fns.listMeetings.mockResolvedValue({
      calendar: true,
      audience: { isAdmin: true, admins: [] },
      team: true,
      rows: [],
      later: [],
      nextCursor: null,
      // What the server counted, over more meetings than it sent.
      counts: { upcoming: 4, past: 12, unwritten: 3 },
      shown: 4,
      bands: null,
      named: { with: null, member: null },
    })
    await mount('meetings', '/meetings', () => null)
    await until('the counts', () =>
      text('[role="tab"]').some((t) => t === 'Upcoming4'),
    )
    expect(text('[role="tab"]')).toEqual(['Upcoming4', 'Past12'])
  })
})

// ---------------------------------------------------------------------------

describe('Mandate', () => {
  it('reads Updated · stages · geos with sans labels, the stage count, and an inline geography field', async () => {
    await mount('mandate', '/mandate', () => ({
      mandate: {
        noteEntityId: 'n1',
        stages: ['seed', 'a', 'b'],
        geos: ['India', 'US'],
        checkMin: 100000,
        checkMax: 500000,
        currency: 'USD',
      },
      note: {
        id: 'n1',
        title: 'Mandate',
        updatedAt: '2026-10-12T10:00:00.000Z',
        bodyJson: null,
      },
      stageOptions: ['pre', 'seed', 'a', 'b', 'c', 'd', 'e', 'f', 'g'].map(
        (id) => ({ id, label: id.toUpperCase() }),
      ),
    }))
    await until('the head', () => title() === 'Mandate')
    expect(document.querySelector('[data-mandate-meta]')?.textContent).toBe(
      'Updated 12 Oct · 3 stages · 2 geos',
    )
    expect(document.body.textContent).toContain('3 of 9')
    expect(document.body.textContent).not.toContain('whole units')
    const labels = Array.from(document.querySelectorAll('.w-24')).map((el) => [
      el.textContent,
      el.className.includes('text-label'),
    ])
    expect(labels).toEqual([
      ['Stages', true],
      ['Geographies', true],
      ['Check size', true],
    ])
    expect(text('[data-geo-chip]')).toEqual(['India×', 'US×'])
    const field = document.querySelector('input[aria-label="Add a geography"]')
    expect(field?.getAttribute('placeholder')).toBe('Singapore…')
    const min = document.querySelector('input[aria-label="Minimum check"]')
    expect(min instanceof HTMLInputElement ? min.value : null).toBe('100,000')
  })
})

// ---------------------------------------------------------------------------

describe('Review', () => {
  it('is the title and Scan for duplicates, with lane tabs and no description', async () => {
    await mount('review', '/review', () => ({
      rows: [],
      scope: null,
      filter: null,
      stoppedPlugins: [],
    }))
    await until('the head', () => title() === 'Review')
    expect(headMeta()).toBeNull()
    expect(head()).toEqual(['Scan for duplicates'])
    expect(document.body.textContent).not.toContain('Reject')
  })

  it('counts its lanes on the tab bar and decides with Dismiss, on flat cards', async () => {
    const side = (id: string, name: string) => ({
      id,
      name,
      kind: 'company',
      createdAt: '2026-10-01T00:00:00.000Z',
      objectSlug: 'company',
      objectSingular: 'Company',
      sourceClass: 'manual',
      sourceCapability: null,
      label: 'manual',
      domains: ['flent.io'],
      identityDomain: null,
      otherNames: [],
      mentionCount: 0,
      valueCount: 0,
      spaces: [],
    })
    const pair = {
      kind: 'duplicate_candidate',
      id: 'pair-1',
      score: 1,
      reason: { shared: 'domain', value: 'flent.io' },
      latestAt: '2026-10-09T10:00:00.000Z',
      a: side('a1', 'Flent'),
      b: side('b1', 'Flent Labs'),
    }
    const card = {
      kind: 'suggestion',
      id: FLENT.id,
      record: { ...FLENT, objectSingular: 'Company' },
      page: null,
      latestAt: '2026-10-14T10:00:00.000Z',
      suggestions: [
        {
          id: 's1',
          kind: 'attribute_patch',
          payload: {},
          rationale: null,
          citations: [],
          fields: [
            {
              slug: 'funding_stage',
              name: 'Funding stage',
              type: 'text',
              options: null,
              isSystem: true,
              value: 'Series A',
              current: 'Seed',
              confidence: 0.82,
            },
          ],
          origin: { via: 'integration' },
          source: 'Apollo',
          createdAt: '2026-10-14T10:00:00.000Z',
          runId: null,
        },
      ],
    }
    await mount('review', '/review', () => ({
      rows: [card, pair],
      scope: null,
      filter: null,
      stoppedPlugins: [],
    }))
    await until('the tabs', () => text('[role="tab"]').length === 3)
    expect(text('[role="tab"]')).toEqual([
      'All2',
      'Suggestions1',
      'Duplicates1',
    ])
    const suggestion = document.querySelector('[data-suggestion-card]')
    expect(suggestion?.querySelector('h2')?.textContent).toBe('Flent')
    expect(
      suggestion?.querySelector('[data-suggestion-meta]')?.textContent,
    ).toBe('Funding stage · via Apollo · 14 Oct')
    expect(
      Array.from(
        suggestion?.querySelectorAll(
          '[data-field-grid] > div:first-child > span',
        ) ?? [],
      ).map((el) => el.textContent),
    ).toEqual(['Proposed', 'Current', 'Confidence', 'Source'])
    expect(suggestion?.textContent).toContain('82%')
    expect(
      Array.from(
        suggestion?.querySelectorAll('[data-suggestion-foot] button') ?? [],
      ).map((el) => el.textContent),
    ).toEqual(['Dismiss', 'Accept'])
    const pairCard = document.querySelector('[data-pair-card]')
    expect(pairCard?.querySelector('h2')?.textContent).toBe(
      'Flent ⇄ Flent Labs',
    )
    expect(pairCard?.textContent).toContain('Same domain · 9 Oct')
    for (const el of document.querySelectorAll(
      'li[data-pair-card], li[data-suggestion-card]',
    ))
      expect(el.className).not.toContain('shadow-solid')
    expect(document.body.textContent).not.toContain('Reject')
  })
})
