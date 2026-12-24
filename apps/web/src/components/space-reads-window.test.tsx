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
import type { SpaceReads } from '#/lib/server-fns'

import type * as WindowModule from './space-reads-window'

/**
 * What the AI reads, mounted in happy-dom through Radix: one title naming
 * the space, a band per kind in reading order, an empty band not drawn, the
 * mandate as prose with no lane, each other row's lane naming where it comes
 * from, and `Done` alone in the foot. No storage word reaches the
 * screen.
 */

vi.mock('#/lib/server-fns', () => ({ getSpaceReads: vi.fn() }))

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let ui: typeof WindowModule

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
  ui = await import('./space-reads-window')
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

const STORAGE = '00000000-0000-4000-8000-000000000002'
const ENERGY = '00000000-0000-4000-8000-000000000001'

const full: SpaceReads = {
  mandate: {
    head: 'Stages: Seed. Geos: IN.',
    text: 'We back climate hardware.',
  },
  criteria: [
    { id: 'c1', text: 'Grid-scale storage.', source: { kind: 'here' } },
    {
      id: 'c2',
      text: 'Batteries and beyond.',
      source: { kind: 'space', spaceId: STORAGE, name: 'Storage' },
    },
    {
      id: 'c3',
      text: 'Anything that moves electrons.',
      source: { kind: 'space', spaceId: ENERGY, name: 'Energy' },
    },
  ],
  memory: [
    { id: 'g1', text: 'Lead with the unit economics.', source: { kind: 'me' } },
    { id: 'g2', text: 'Say MWh, not kWh.', source: { kind: 'here' } },
    { id: 'g3', text: 'Plain words.', source: { kind: 'fund' } },
  ],
  terms: [
    {
      id: 't1',
      name: 'Stage',
      definition: 'A rocket stage.',
      source: { kind: 'here' },
    },
    {
      id: 't2',
      name: 'ARR',
      definition: 'Annual recurring revenue.',
      source: { kind: 'workspace' },
    },
  ],
}

function mount(
  reads: SpaceReads,
  onOpenChange: (open: boolean) => void = () => {},
) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const { ReadsWindow } = ui
  act(() => {
    root?.render(
      <ReadsWindow
        open
        onOpenChange={onOpenChange}
        name="Grid batteries"
        load={{ state: 'open', reads }}
      />,
    )
  })
}

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

const sheet = () => {
  const el = document.querySelector('[data-slot="dialog-content"]')
  if (!el) throw new Error('no window')
  return el
}

/** Each band's rows as [text, lane]; the mandate as its lines, no lane. */
const bands = () =>
  Array.from(sheet().querySelectorAll('section')).map((s) => ({
    label: text(s.querySelector('[data-band]')),
    rows: Array.from(
      s.querySelectorAll('[data-reads-row], [data-reads-mandate]'),
    ).map((r) =>
      r.hasAttribute('data-reads-mandate')
        ? Array.from(r.querySelectorAll('p')).map((p) => text(p))
        : [
            text(r.querySelector('p')),
            text(r.querySelector('[data-reads-lane]')),
          ],
    ),
  }))

describe('what the AI reads, the window', () => {
  it('draws the bands in reading order, each row with its lane', () => {
    mount(full)
    expect(text(sheet().querySelector('[data-slot="dialog-header"]'))).toBe(
      'What the AI reads · Grid batteries',
    )
    expect(bands()).toEqual([
      {
        label: 'Mandate',
        rows: [['Stages: Seed. Geos: IN.', 'We back climate hardware.']],
      },
      {
        label: 'Criteria',
        rows: [
          ['Grid-scale storage.', 'This space'],
          ['Batteries and beyond.', 'Storage'],
          ['Anything that moves electrons.', 'Energy'],
        ],
      },
      {
        label: 'Memory',
        rows: [
          ['Lead with the unit economics.', 'Only me'],
          ['Say MWh, not kWh.', 'This space'],
          ['Plain words.', 'The fund'],
        ],
      },
      {
        label: 'Terms',
        rows: [
          ['Stage A rocket stage.', 'This space'],
          ['ARR Annual recurring revenue.', 'Workspace'],
        ],
      },
    ])
    expect(
      sheet().querySelectorAll('[data-reads-mandate] [data-reads-lane]'),
    ).toHaveLength(0)
    // A band head is the shared group band; a row's text wraps, whole.
    const band = sheet().querySelector('[data-band]')
    expect(band?.querySelector('h3')?.className).toContain('label-caps')
    expect(sheet().querySelector('[data-reads-row] p')?.className).toContain(
      'whitespace-pre-wrap',
    )
  })

  it('leaves out a band with nothing in it', () => {
    mount({ ...full, mandate: null, memory: [] })
    expect(bands().map((b) => b.label)).toEqual(['Criteria', 'Terms'])
  })

  it('ends on Done alone and says no storage word', () => {
    const changes: Array<boolean> = []
    mount(full, (open) => {
      changes.push(open)
    })
    const foot = sheet().querySelector('[data-slot="dialog-footer"]')
    const buttons = Array.from(foot?.querySelectorAll('button') ?? [])
    expect(buttons.map((b) => text(b))).toEqual(['Done'])
    expect(text(sheet()).toLowerCase()).not.toMatch(
      /guidance|superseded|\bline\b|\bkind\b/,
    )
    act(() => buttons.at(0)?.click())
    expect(changes).toEqual([false])
  })
})
