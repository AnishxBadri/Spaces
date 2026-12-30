import { Effect } from 'effect'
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
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { company, entity, note, standingLine } from '@spaces/db/schema'
import { placeByApp } from '@spaces/core/writes/filings/write'
import { setSpaceCriteriaProgram } from '@spaces/core/writes/entities/space'
import { formatDay } from '@spaces/core/format'
import { ClockProvider } from '#/components/clock'
import { createSpaceRow } from '#/lib/server/shared'
import { recordSpaces } from './filed-in'
import type { RecordFiling } from './filed-in'
import type * as SectionModule from '#/components/record/spaces-section'
import type * as RouterModule from '@tanstack/react-router'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A company's Spaces section: the app's placement shows its mark, the mark
 * opens what it was judged on, and `Keep` and `Wrong` are held behind the
 * toast's `Undo` before their server fns run. Server fns are stubs; the
 * placement read is the real one.
 */

const fns = vi.hoisted(() => ({
  pinPlacement: vi.fn(async () => ({ kept: true })),
  markPlacementWrong: vi.fn(async () => ({ suggestionId: 'x' })),
  isLaneRouted: vi.fn(async () => ({ normal: false, sensitive: false })),
}))

vi.mock('#/lib/server-fns', () => ({
  pinPlacement: fns.pinPlacement,
  markPlacementWrong: fns.markPlacementWrong,
  isLaneRouted: fns.isLaneRouted,
  suggestSpaces: vi.fn(),
  suggestSpacesStatus: vi.fn(async () => ({ state: 'idle' })),
  tagIntoSpace: vi.fn(),
  untagFromSpace: vi.fn(),
}))

const toasts = vi.hoisted(() => {
  type Action = { label: string; onClick: () => void }
  const shown: Array<{ message: string; action?: Action }> = []
  const toast = Object.assign(
    (message: string, opts?: { action?: Action }) => {
      shown.push(opts?.action ? { message, action: opts.action } : { message })
    },
    {
      error: () => {},
      success: () => {},
      message: () => {},
      dismiss: () => {},
    },
  )
  return { shown, toast }
})

vi.mock('sonner', () => ({ toast: toasts.toast }))

const CLOCK_NOW = '2026-11-20T12:00:00.000Z'
const me = FIXTURE_ACTOR.id

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let section: typeof SectionModule
let router: typeof RouterModule
let root: Root

beforeAll(async () => {
  for (const name of Object.getOwnPropertyNames(win))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      vi.stubGlobal(name, Reflect.get(win, name))
  vi.stubGlobal('window', win)
  vi.stubGlobal('self', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', win.navigator)
  vi.stubGlobal('HTMLElement', win.HTMLElement)
  vi.stubGlobal('Element', win.Element)
  vi.stubGlobal('Node', win.Node)
  for (const name of [
    'Event',
    'CustomEvent',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'PointerEvent',
  ])
    vi.stubGlobal(name, Reflect.get(win, name))
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  section = await import('#/components/record/spaces-section')
  router = await import('@tanstack/react-router')
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

beforeEach(() => {
  toasts.shown.length = 0
  fns.pinPlacement.mockClear()
  fns.markPlacementWrong.mockClear()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
})

async function mount(entityId: string, spaces: ReadonlyArray<RecordFiling>) {
  const { RouterProvider, createMemoryHistory, createRootRoute, createRouter } =
    router
  const r = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <section.RecordSpacesSection
          entityId={entityId}
          spaces={spaces}
          allSpaces={[]}
        />
      ),
    }),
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

const mark = () => document.querySelector<HTMLElement>('[data-where-from]')

/** Press the mark: its popover opens, as on hover or focus. */
async function openMark() {
  const m = mark()
  if (m === null) throw new Error('no where-from mark')
  await act(async () => m.click())
  const sheet = document.querySelector<HTMLElement>('[data-placement-why]')
  if (sheet === null) throw new Error('the popover did not open')
  return sheet
}

async function press(sheet: HTMLElement, name: string) {
  const button = [...sheet.querySelectorAll('button')].find(
    (b) => b.textContent === name,
  )
  if (button === undefined) throw new Error(`no ${name} button`)
  await act(async () => button.click())
}

async function aCompany(name: string): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'company', canonicalName: name, createdBy: me })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity insert returned nothing')
  await db.insert(company).values({ entityId: row.id })
  return row.id
}

/** An app placement in a fixture: no database, the shape the reader returns. */
const placed = (id: string, name: string): RecordFiling => ({
  id,
  name,
  archived: false,
  strength: 'does',
  filing: {
    by: 'app',
    at: '2026-11-02T09:00:00.000Z',
    line: { text: 'Sells into utilities', spaceId: id, spaceName: name },
    example: null,
    passage: null,
  },
})

const CO = '00000000-0000-4000-8000-000000000001'
const SP = '00000000-0000-4000-8000-000000000002'

describe("a company's Spaces section", () => {
  it('opens on the mark the line with its space, the example, the passage and the day', async () => {
    const sp = await createSpaceRow('Grid batteries', null, me)
    await Effect.runPromise(
      setSpaceCriteriaProgram(me, {
        id: sp,
        criteria: 'Makes storage for the grid, not resellers',
      }),
    )
    const line = (
      await db
        .select({ id: standingLine.id })
        .from(standingLine)
        .where(eq(standingLine.spaceId, sp))
    ).at(0)
    if (!line) throw new Error('no criteria line')
    const co = await aCompany('Voltaic Harbour')
    const like = await aCompany('Cellstack Works')
    const memo = (
      await db
        .insert(entity)
        .values({ kind: 'note', canonicalName: 'First call', createdBy: me })
        .returning({ id: entity.id })
    ).at(0)
    if (!memo) throw new Error('note insert returned nothing')
    await db.insert(note).values({
      entityId: memo.id,
      title: 'First call',
      bodyMd: 'Sells to utilities',
      authorId: me,
    })
    await db.transaction((tx) =>
      placeByApp(tx, {
        entityId: co,
        spaceId: sp,
        strength: 'does',
        reason: { lineId: line.id, passage: `note:${memo.id}` },
        reasonExampleId: like,
        confidence: null,
      }),
    )

    const filings = await recordSpaces(co)
    await mount(co, filings)
    const sheet = await openMark()

    expect(sheet.textContent).toContain('Criteria · Grid batteries')
    expect(sheet.textContent).toContain(
      'Makes storage for the grid, not resellers',
    )
    const at = filings.at(0)?.filing.at
    if (at === undefined) throw new Error('no filing read')
    expect(sheet.textContent).toContain(formatDay(at, CLOCK_NOW))
    expect(
      sheet.querySelector(`a[href="/companies/${like}"]`)?.textContent,
    ).toBe('Cellstack Works')
    expect(
      sheet.querySelector(`a[href="/notes/${memo.id}"]`)?.textContent,
    ).toBe('First call')
  })

  it('Keep takes the mark off at once and pins the filing when the hold runs out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount(CO, [placed(SP, 'Grid batteries')])
    await press(await openMark(), 'Keep')

    expect(mark()).toBeNull()
    expect(document.querySelector(`a[href="/spaces/${SP}"]`)).not.toBeNull()
    expect(toasts.shown.at(-1)?.message).toBe('Kept in Grid batteries')
    expect(fns.pinPlacement).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(fns.pinPlacement).toHaveBeenCalledWith({
      data: { entityId: CO, spaceId: SP },
    })
  })

  it('Wrong takes the row out, and Undo brings it back with nothing written', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mount(CO, [placed(SP, 'Grid batteries')])
    await press(await openMark(), 'Wrong')

    expect(document.querySelector(`a[href="/spaces/${SP}"]`)).toBeNull()
    const shown = toasts.shown.at(-1)
    expect(shown?.message).toBe('Removed from Grid batteries')

    await act(async () => shown?.action?.onClick())
    expect(document.querySelector(`a[href="/spaces/${SP}"]`)).not.toBeNull()
    expect(mark()).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(fns.markPlacementWrong).not.toHaveBeenCalled()
  })
})
