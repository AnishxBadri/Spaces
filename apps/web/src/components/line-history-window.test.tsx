import { Window } from 'happy-dom'
import { act } from 'react'
import type { Root, createRoot as CreateRoot } from 'react-dom/client'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { HistoryRow } from '@spaces/core/standing/history'

import type * as ClockModule from './clock'
import type * as WindowModule from './line-history-window'

/**
 * A criteria history window, mounted in happy-dom through Radix: one title
 * naming what and whose, the rows newest first with their authors and days,
 * the gap between a clear and the next wording with who cleared it, no name
 * on a carried-over wording, and `Done` alone in the foot. No storage word
 * reaches the screen.
 */

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let ui: typeof WindowModule
let clock: typeof ClockModule

beforeAll(async () => {
  vi.stubGlobal('window', win)
  vi.stubGlobal('self', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', win.navigator)
  for (const name of [
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MouseEvent',
    'FocusEvent',
  ])
    vi.stubGlobal(name, Reflect.get(win, name))
  // Radix's focus scope and portal reach for the DOM's classes.
  for (const name of Object.getOwnPropertyNames(win))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      vi.stubGlobal(name, Reflect.get(win, name))
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  ui = await import('./line-history-window')
  clock = await import('./clock')
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root | null = null

afterEach(async () => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
  // Radix's focus scope hands focus back on a timer; let it run here.
  await new Promise((resolve) => setTimeout(resolve, 10))
})

const NOW = '2026-12-23T12:00:00.000Z'

const wording = (
  id: string,
  text: string,
  author: string | null,
  from: string,
  to: string | null,
): HistoryRow => ({ kind: 'wording', id, text, author, from, to })

function mount(rows: ReadonlyArray<HistoryRow>, onOpenChange = () => {}) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const { LineHistoryWindow } = ui
  act(() => {
    root?.render(
      <clock.ClockProvider now={NOW}>
        <LineHistoryWindow
          open
          onOpenChange={onOpenChange}
          title="Criteria"
          name="Energy storage"
          gapLabel="No criteria"
          load={{ state: 'open', rows }}
        />
      </clock.ClockProvider>,
    )
  })
}

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

/** A row's printed parts, one space between each. */
const rowText = (el: Element | undefined) =>
  Array.from(el?.querySelectorAll('p, span') ?? [])
    .map((part) => text(part))
    .join(' ')

const sheet = () => {
  const el = document.querySelector('[data-slot="dialog-content"]')
  if (!el) throw new Error('no window')
  return el
}

const rowsOf = () => Array.from(sheet().querySelectorAll('[data-history-row]'))

describe('the criteria history window', () => {
  it('lists a twice-changed criteria as three rows, newest first, the live one marked', () => {
    mount([
      wording(
        'c',
        'Any battery chemistry.',
        'Priya Raman',
        '2026-11-12T10:00:00.000Z',
        null,
      ),
      wording(
        'b',
        'Grid and home batteries.',
        'Ana Ruiz',
        '2026-09-04T10:00:00.000Z',
        '2026-11-12T10:00:00.000Z',
      ),
      wording(
        'a',
        'Grid batteries.',
        'Priya Raman',
        '2025-06-01T10:00:00.000Z',
        '2026-09-04T10:00:00.000Z',
      ),
    ])
    const rows = rowsOf()
    expect(rows.map(rowText)).toEqual([
      'Any battery chemistry. Priya Raman since 12 Nov',
      'Grid and home batteries. Ana Ruiz 4 Sep – 12 Nov',
      'Grid batteries. Priya Raman 1 Jun 2025 – 4 Sep',
    ])
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual([
      'true',
      null,
      null,
    ])
    expect(text(sheet().querySelector('[data-slot="dialog-header"]'))).toBe(
      'Criteria · Energy storage',
    )
  })

  it('puts a No criteria row with who cleared it and its days between a clear and the next wording', () => {
    mount([
      wording(
        'b',
        'Home batteries.',
        'Ana Ruiz',
        '2026-11-12T10:00:00.000Z',
        null,
      ),
      {
        kind: 'gap',
        author: 'Bo Lind',
        from: '2026-10-01T10:00:00.000Z',
        to: '2026-11-12T10:00:00.000Z',
      },
      wording(
        'a',
        'Grid batteries.',
        'Ana Ruiz',
        '2026-09-04T10:00:00.000Z',
        '2026-10-01T10:00:00.000Z',
      ),
    ])
    expect(rowsOf().map((r) => r.getAttribute('data-history-row'))).toEqual([
      'live',
      'gap',
      'ended',
    ])
    expect(rowText(rowsOf().at(1))).toBe('No criteria Bo Lind 1 Oct – 12 Nov')
  })

  it('shows a carried-over wording with its days and no name', () => {
    mount([
      wording('a', 'Carried over.', null, '2026-06-01T12:00:00.000Z', null),
    ])
    const row = rowsOf().at(0)
    expect(rowText(row)).toBe('Carried over. since 1 Jun')
    expect(row?.querySelectorAll('.text-label')).toHaveLength(0)
  })

  it('ends on Done alone, which closes it, and prints no storage word', () => {
    const onOpenChange = vi.fn()
    mount(
      [
        wording(
          'b',
          'Home batteries.',
          'Ana Ruiz',
          '2026-11-12T10:00:00.000Z',
          null,
        ),
        {
          kind: 'gap',
          author: null,
          from: '2026-10-01T10:00:00.000Z',
          to: '2026-11-12T10:00:00.000Z',
        },
      ],
      onOpenChange,
    )
    const foot = sheet().querySelector('[data-slot="dialog-footer"]')
    const buttons = Array.from(foot?.querySelectorAll('button') ?? [])
    expect(buttons.map(text)).toEqual(['Done'])
    expect(sheet().querySelectorAll('[data-window-close]')).toHaveLength(0)
    expect(text(sheet())).not.toMatch(/superseded|\bline\b/i)
    act(() => buttons.at(0)?.click())
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
