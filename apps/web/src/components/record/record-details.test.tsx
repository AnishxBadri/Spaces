import { act, useState } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttributeDialog } from '#/components/attributes/attribute-dialog'
import type { EditableAttribute } from '#/components/attributes/attribute-dialog'
import { RailField } from '#/components/attributes/rail-field'
import { ValueEditor } from '#/components/attributes/value-editor'
import type { RegistryEntry } from '#/components/attributes/value-editor'
import { ClockProvider } from '#/components/clock'
import { LongTextParagraph, LongTextParagraphs } from './long-text'
import { PropertyFold } from './property-fold'
import { RenamePersonDialog } from './rename-person'
import { PropertyCell, PropertyGrid } from './record-parts'

/**
 * A record's details, as the rail and Overview print them: values that are
 * never cut without their whole text in a `title`, a url that reads as a
 * link, and a long text attribute as an Overview paragraph that edits in
 * place — blur commits, Esc reverts.
 * - happy-dom's globals go in by hand before React loads, as in the other
 *   window tests.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/companies/x' })
  for (const key of [
    'window',
    'document',
    'navigator',
    'location',
    'Node',
    'NodeFilter',
    'Element',
    'SVGElement',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Text',
    'DocumentFragment',
    'ShadowRoot',
    'Event',
    'CustomEvent',
    'UIEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'FocusEvent',
    'MutationObserver',
    'ResizeObserver',
    'DOMRect',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ])
    Reflect.set(globalThis, key, Reflect.get(win, key))
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

const updateAttribute = vi.hoisted(() =>
  vi.fn((_: unknown) => Promise.resolve({})),
)
vi.mock('#/lib/server-fns', () => ({
  listUsers: vi.fn(),
  searchEntities: vi.fn(),
  listObjects: vi.fn(() => Promise.resolve([])),
  createAttribute: vi.fn(() => Promise.resolve({})),
  updateAttribute,
}))

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)))

async function mount(node: ReactNode) {
  host = document.createElement('div')
  document.body.appendChild(host)
  const r = createRoot(host)
  root = r
  act(() =>
    r.render(
      <ClockProvider now="2026-11-11T12:00:00.000Z">{node}</ClockProvider>,
    ),
  )
  await flush()
  return host
}

const fire = async (el: Element, event: Event) => {
  act(() => {
    el.dispatchEvent(event)
  })
  await flush()
}

/** React's controlled textarea reads its value through the native setter. */
function type(el: HTMLTextAreaElement, text: string) {
  const set = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(el),
    'value',
  )?.set
  act(() => {
    set?.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const def = (
  attrType: string,
  options: RegistryEntry['options'] = null,
): RegistryEntry => ({
  slug: attrType,
  name: attrType,
  type: attrType,
  options,
  isSystem: false,
})

const classes = (el: Element | null) => (el?.className ?? '').split(/\s+/)

describe('the rail’s rows', () => {
  it('are unboxed: a 104px label lane that wraps, the value after it, a rule under each', async () => {
    const el = await mount(
      <PropertyGrid>
        <PropertyCell label="Founded">2019</PropertyCell>
        <PropertyCell label="A label long enough to wrap twice">x</PropertyCell>
      </PropertyGrid>,
    )
    const grid = el.querySelector('[data-property-grid]')
    // A rule over the first row, no box round them.
    expect(classes(grid)).toEqual(
      expect.arrayContaining(['border-t', 'border-rule']),
    )
    expect(classes(grid)).not.toContain('border')
    for (const label of el.querySelectorAll('[data-property-label]')) {
      expect(classes(label)).toEqual(
        expect.arrayContaining([
          'w-26',
          'shrink-0',
          'text-label',
          'text-graphite',
          'break-words',
        ]),
      )
      // No bone label column, no rule beside it, never cut.
      expect(classes(label)).not.toContain('bg-bone')
      expect(classes(label)).not.toContain('border-r')
      expect(label.outerHTML).not.toContain('truncate')
      const value = label.nextElementSibling
      expect(classes(value)).toEqual(
        expect.arrayContaining(['min-h-8', 'flex-1']),
      )
      expect(classes(value)).not.toContain('bg-paper')
      expect(classes(label.parentElement)).toEqual(
        expect.arrayContaining(['border-b', 'border-rule', 'flex-wrap']),
      )
    }
  })

  it('lets a mono value drop under its label: sized to its text, not to what is left', async () => {
    const el = await mount(
      <PropertyCell label="Domains" wide>
        bharatphotonics-industrial-lasers.co.in
      </PropertyCell>,
    )
    const value = el.querySelector('[data-property-value]')
    expect(classes(value)).toContain('flex-auto')
    expect(classes(value)).not.toContain('flex-1')
  })
})

describe('a value is never cut silently', () => {
  it('wraps a long text value in a growing textarea, never a one-line input', async () => {
    const long =
      'Fibre lasers for domestic manufacturing, sold to sheet-metal shops as a cheaper, locally serviced alternative to imported units.'
    const el = await mount(
      <ValueEditor
        def={def('text')}
        value={long}
        variant="field"
        onSave={() => undefined}
      />,
    )
    const area = el.querySelector('textarea')
    expect(area?.value).toBe(long)
    expect(classes(area)).toEqual(
      expect.arrayContaining(['break-words', 'resize-none', 'min-h-8']),
    )
    expect(el.querySelector('input')).toBeNull()
    expect(el.innerHTML).not.toContain('truncate')
  })

  it('cuts a long domain in the middle, whole in its title, chip-less', async () => {
    const long = 'bharatphotonics-industrial-lasers.co.in'
    const el = await mount(
      <ValueEditor
        def={def('domain', { multi: true })}
        value={['bharatphotonics.com', long]}
        variant="field"
        onSave={() => undefined}
      />,
    )
    const cut = el.querySelector(`[title="${long}"]`)
    expect(cut).not.toBeNull()
    // Head that ellipsizes, tail that stays: the suffix survives the cut.
    expect(cut?.lastElementChild?.textContent).toBe('ers.co.in')
    expect(cut?.textContent).toBe(long)
    // One value per line, no bordered chip at rest.
    expect(el.textContent).toContain('bharatphotonics.com')
    expect(el.querySelector('.border-rule.bg-paper')).toBeNull()
  })

  it('prints a single domain cut in the middle at rest, the input over it holding the whole value', async () => {
    const long = 'bharatphotonics-industrial-lasers.co.in'
    const el = await mount(
      <ValueEditor
        def={def('domain')}
        value={long}
        variant="field"
        onSave={() => undefined}
      />,
    )
    const input = el.querySelector('input')
    expect(input?.value).toBe(long)
    expect(input?.getAttribute('title')).toBe(long)
    expect(classes(input)).toContain('text-transparent')
    const rest = el.querySelector('[data-value-at-rest]')
    expect(rest?.querySelector(`[title="${long}"]`)?.textContent).toBe(long)
  })

  it('reads a url as host and path with an ↗ that opens it, and keeps the click on the value for editing', async () => {
    const url = 'https://www.bharatphotonics-industrial-lasers.co.in/about/'
    const el = await mount(
      <ValueEditor
        def={def('url')}
        value={url}
        variant="field"
        onSave={() => undefined}
      />,
    )
    const rest = el.querySelector('[data-value-at-rest]')
    expect(rest?.textContent).toBe(
      'bharatphotonics-industrial-lasers.co.in/about',
    )
    expect(el.querySelector('input')?.getAttribute('title')).toBe(url)
    const link = el.querySelector('a')
    expect(link?.getAttribute('href')).toBe(url)
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noreferrer')
    expect(link?.textContent).toBe('↗')
  })

  it('opens no link for anything but a web address', async () => {
    const el = await mount(
      <ValueEditor
        def={def('url')}
        value="javascript:alert(1)"
        variant="field"
        onSave={() => undefined}
      />,
    )
    expect(el.querySelector('a')).toBeNull()
  })
})

describe('a long text paragraph', () => {
  const text = 'Builds 1–6 kW fibre laser sources in Coimbatore.'

  it('prints its label and the text at the body step, clamped to three lines', async () => {
    const el = await mount(
      <LongTextParagraph
        def={{ slug: 'description', name: 'Description' }}
        text={text}
        open={false}
        onSave={() => Promise.resolve()}
      />,
    )
    expect(el.textContent).toContain('Description')
    const body = el.querySelector('[data-long-text-body]')
    expect(body?.textContent).toBe(text)
    expect(classes(body)).toContain('line-clamp-3')
    expect(classes(body?.parentElement ?? null)).toContain('text-body')
    expect(el.querySelector('textarea')).toBeNull()
  })

  it('opens a textarea in place on a click, commits on blur, with no Save button', async () => {
    const saved: Array<string | null> = []
    const el = await mount(
      <LongTextParagraph
        def={{ slug: 'description', name: 'Description' }}
        text={text}
        open={false}
        onSave={(v) => {
          saved.push(v)
          return Promise.resolve()
        }}
      />,
    )
    const body = el.querySelector('[data-long-text-body]')
    if (body === null) throw new Error('no body')
    await fire(body, new MouseEvent('click', { bubbles: true }))
    const area = el.querySelector('textarea')
    if (area === null) throw new Error('no editor')
    expect(area.value).toBe(text)
    expect(el.querySelectorAll('button')).toHaveLength(0)
    type(area, 'Pilot customers in Pune.')
    await fire(area, new FocusEvent('focusout', { bubbles: true }))
    expect(saved).toEqual(['Pilot customers in Pune.'])
    expect(el.querySelector('textarea')).toBeNull()
    expect(el.querySelector('[data-long-text-body]')?.textContent).toBe(
      'Pilot customers in Pune.',
    )
  })

  it('reverts on Esc and writes nothing', async () => {
    const saved: Array<string | null> = []
    const el = await mount(
      <LongTextParagraph
        def={{ slug: 'description', name: 'Description' }}
        text={text}
        open={false}
        onSave={(v) => {
          saved.push(v)
          return Promise.resolve()
        }}
      />,
    )
    const body = el.querySelector('[data-long-text-body]')
    if (body === null) throw new Error('no body')
    await fire(body, new MouseEvent('click', { bubbles: true }))
    const area = el.querySelector('textarea')
    if (area === null) throw new Error('no editor')
    type(area, 'Something else')
    await fire(
      area,
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
    await fire(area, new FocusEvent('focusout', { bubbles: true }))
    expect(saved).toEqual([])
    expect(el.querySelector('textarea')).toBeNull()
    expect(el.querySelector('[data-long-text-body]')?.textContent).toBe(text)
  })

  it('holds a refused write crimson and keeps the stored text', async () => {
    const el = await mount(
      <LongTextParagraph
        def={{ slug: 'description', name: 'Description' }}
        text={text}
        open={false}
        onSave={() => Promise.reject(new Error('description: too long'))}
      />,
    )
    const body = el.querySelector('[data-long-text-body]')
    if (body === null) throw new Error('no body')
    await fire(body, new MouseEvent('click', { bubbles: true }))
    const area = el.querySelector('textarea')
    if (area === null) throw new Error('no editor')
    type(area, 'x'.repeat(3000))
    await fire(area, new FocusEvent('focusout', { bubbles: true }))
    await flush()
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('too long')
    expect(el.querySelector('.border-destructive')).not.toBeNull()
    expect(el.querySelector('[data-long-text-body]')?.textContent).toBe(text)
  })

  it('shows Overview only the filled ones, and an empty one once the fold opens it, straight to its editor', async () => {
    const defs = [
      {
        slug: 'description',
        name: 'Description',
        type: 'text',
        options: { longText: true },
      },
      {
        slug: 'thesis',
        name: 'Thesis',
        type: 'text',
        options: { longText: true },
      },
      { slug: 'location', name: 'Location', type: 'text', options: {} },
    ]
    const values: Record<string, string | null> = {
      description: text,
      thesis: null,
      location: 'Pune',
    }
    const el = await mount(
      <LongTextParagraphs
        defs={defs}
        valueOf={(d) => values[d.slug]}
        opened={[]}
        onSave={() => Promise.resolve()}
      />,
    )
    const shown = () =>
      [...el.querySelectorAll('[data-long-text]')].map((s) =>
        s.getAttribute('data-long-text'),
      )
    expect(shown()).toEqual(['description'])
    act(() => root?.unmount())
    const opened = await mount(
      <LongTextParagraphs
        defs={defs}
        valueOf={(d) => values[d.slug]}
        opened={['thesis']}
        onSave={() => Promise.resolve()}
      />,
    )
    expect(
      [...opened.querySelectorAll('[data-long-text]')].map((s) =>
        s.getAttribute('data-long-text'),
      ),
    ).toEqual(['description', 'thesis'])
    expect(
      opened.querySelector('[data-long-text="thesis"] textarea'),
    ).not.toBeNull()
  })
})

describe('the empty attributes fold', () => {
  const attr = (
    slug: string,
    name: string,
    attrType = 'text',
    options: RegistryEntry['options'] = null,
  ): RegistryEntry => ({ slug, name, type: attrType, options, isSystem: false })
  const location = attr('location', 'Location')
  const industry = attr('industry', 'Industry')
  const arr = attr('arr', 'ARR', 'number')
  const description = attr('description', 'Description', 'text', {
    longText: true,
  })
  const phase = attr('phase', 'Phase', 'status', {
    options: [{ id: 'live', label: 'Live', group: 'active' }],
  })

  /** A rail over values it holds, so a set row prints as a filled one. */
  function Rail({
    defs: initialDefs,
    initial,
    onPickAway,
    create = false,
    custom = false,
    saved = [],
  }: {
    defs: Array<RegistryEntry>
    initial: Record<string, unknown>
    onPickAway?: (def: RegistryEntry) => void
    create?: boolean
    /** Wired as a custom record's page is: its status picked on the rail. */
    custom?: boolean
    /** Every write the rail sends, `[slug, value]`. */
    saved?: Array<[string, unknown]>
  }) {
    const [defs, setDefs] = useState(initialDefs)
    const [values, setValues] = useState(initial)
    return (
      <PropertyGrid>
        <PropertyFold
          defs={defs}
          valueOf={(d) => values[d.slug]}
          away={(d) => d.options?.longText === true}
          onPickAway={onPickAway}
          settableStatus={custom}
          render={(d) => (
            <RailField
              key={d.slug}
              def={d}
              value={values[d.slug] ?? null}
              objectPlural="Companies"
              statusEdit={custom ? 'pick' : undefined}
              onSave={(v) => {
                saved.push([d.slug, v])
                setValues((now) => ({ ...now, [d.slug]: v }))
                return Promise.resolve()
              }}
            />
          )}
          create={
            create
              ? ({ open, onOpenChange }) =>
                  open ? (
                    <button
                      type="button"
                      data-created
                      onClick={() => {
                        setDefs((now) => [...now, attr('fit', 'Thesis fit')])
                        onOpenChange(false)
                      }}
                    />
                  ) : null
              : undefined
          }
        />
      </PropertyGrid>
    )
  }

  const click = (el: Element) =>
    fire(el, new MouseEvent('click', { bubbles: true }))
  const labels = (el: HTMLElement) =>
    [...el.querySelectorAll('[data-property-label]')].map((l) => l.textContent)
  const resting = (el: HTMLElement) =>
    [...el.querySelectorAll('[data-empty-dash]')].map((d) => d.textContent)
  const foot = (el: HTMLElement) => {
    const found = el.querySelector<HTMLButtonElement>('[data-property-foot]')
    if (found === null) throw new Error('no fold row')
    return found
  }
  const named = (el: HTMLElement, text: string) => {
    const found = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === text,
    )
    if (found === undefined) throw new Error(`no ${text}`)
    return found
  }
  async function setText(el: HTMLElement, name: string, text: string) {
    const area = el.querySelector<HTMLTextAreaElement>(
      `textarea[aria-label="${name}"]`,
    )
    if (area === null) throw new Error(`no ${name} editor`)
    await fire(area, new FocusEvent('focusin', { bubbles: true }))
    type(area, text)
    await fire(area, new FocusEvent('focusout', { bubbles: true }))
  }

  it('opens in place into a Set row per empty attribute, keeping focus on its button, and sends a long text to Overview', async () => {
    const picked: Array<string> = []
    const el = await mount(
      <Rail
        // Where a status moves only by Move stage, an empty one has no rail
        // editor: never a Set row, never counted.
        defs={[location, phase, description, industry, arr]}
        initial={{ location: 'Pune' }}
        onPickAway={(d) => picked.push(d.slug)}
      />,
    )
    expect(labels(el)).toEqual(['Location'])
    expect(foot(el).textContent).toBe('3 empty')
    expect(foot(el).getAttribute('aria-expanded')).toBe('false')
    const pressed = foot(el)
    pressed.focus()
    await click(pressed)
    expect(labels(el)).toEqual(['Location', 'Description', 'Industry', 'ARR'])
    expect(el.textContent).toContain('Set Description')
    expect(resting(el)).toEqual(['Set Industry', 'Set ARR'])
    expect(document.querySelector('[data-radix-popper-content-wrapper]')).toBe(
      null,
    )
    expect(foot(el)).toBe(pressed)
    expect(pressed.textContent).toBe('Fewer')
    expect(pressed.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(pressed)
    // The long text edits in Overview: the click opens nothing in the rail.
    await click(named(el, 'Set Description'))
    expect(picked).toEqual(['description'])
    expect(el.querySelector('textarea[aria-label="Description"]')).toBeNull()
  })

  it('sets a value from its Set row, which stays in its place as a filled row', async () => {
    const el = await mount(
      <Rail defs={[industry, location, arr]} initial={{ location: 'Pune' }} />,
    )
    await click(foot(el))
    expect(labels(el)).toEqual(['Location', 'Industry', 'ARR'])
    await setText(el, 'Industry', 'Lasers')
    expect(labels(el)).toEqual(['Location', 'Industry', 'ARR'])
    expect(
      el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Industry"]')
        ?.value,
    ).toBe('Lasers')
    expect(resting(el)).toEqual(['Set ARR'])
    expect(foot(el).textContent).toBe('Fewer')
  })

  it('ends the list on New attribute…, whose new attribute joins the open list', async () => {
    const el = await mount(
      <Rail
        defs={[location, industry]}
        initial={{ location: 'Pune' }}
        create
      />,
    )
    expect(() => named(el, 'New attribute…')).toThrow()
    await click(foot(el))
    const ends = [...el.querySelectorAll('button')]
      .map((b) => b.textContent)
      .slice(-2)
    expect(ends).toEqual(['New attribute…', 'Fewer'])
    await click(named(el, 'New attribute…'))
    const created = el.querySelector('[data-created]')
    if (created === null) throw new Error('no create window')
    await click(created)
    expect(labels(el)).toEqual(['Location', 'Industry', 'Thesis fit'])
    expect(resting(el)).toEqual(['Set Industry', 'Set Thesis fit'])
    expect(foot(el).textContent).toBe('Fewer')
    act(() => root?.unmount())
    // Nothing empty: New attribute… alone, never a 0 empty; without
    // create, no row at all.
    const full = await mount(
      <Rail defs={[location]} initial={{ location: 'Pune' }} create />,
    )
    expect(full.querySelector('[data-property-foot]')).toBeNull()
    expect(named(full, 'New attribute…')).toBeDefined()
    act(() => root?.unmount())
    const bare = await mount(
      <Rail defs={[location]} initial={{ location: 'Pune' }} />,
    )
    expect(bare.querySelectorAll('button')).toHaveLength(0)
  })

  it('folds back on Fewer: a set row in its registry place, the rest counted', async () => {
    const el = await mount(
      <Rail defs={[industry, location, arr]} initial={{ location: 'Pune' }} />,
    )
    expect(foot(el).textContent).toBe('2 empty')
    await click(foot(el))
    await setText(el, 'Industry', 'Lasers')
    const pressed = foot(el)
    pressed.focus()
    await click(pressed)
    expect(labels(el)).toEqual(['Industry', 'Location'])
    expect(pressed.textContent).toBe('1 empty')
    expect(pressed.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(pressed)
  })

  /** Opens a picker by its trigger's label, as a keyboard does. */
  async function openPicker(el: HTMLElement, name: string) {
    const trigger = el.querySelector(`button[aria-label="${name}"]`)
    if (trigger === null) throw new Error(`no ${name} picker`)
    await fire(
      trigger,
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
  }
  const menuItem = (text: string) => {
    const found = [...document.querySelectorAll('[role="menuitem"]')].find(
      (m) => m.textContent === text,
    )
    if (found === undefined) throw new Error(`no ${text} item`)
    return found
  }

  it('on a custom record, offers an empty status as any empty attribute, and picks it through the rail write', async () => {
    const saved: Array<[string, unknown]> = []
    const el = await mount(
      <Rail
        custom
        saved={saved}
        defs={[location, phase, industry]}
        initial={{ location: 'Pune' }}
      />,
    )
    expect(foot(el).textContent).toBe('2 empty')
    await click(foot(el))
    expect(labels(el)).toEqual(['Location', 'Phase', 'Industry'])
    expect(resting(el)).toEqual(['Set Phase', 'Set Industry'])
    await openPicker(el, 'Phase')
    await click(menuItem('Live'))
    expect(saved).toEqual([['phase', 'live']])
    expect(resting(el)).toEqual(['Set Industry'])
    expect(el.querySelector('[title*="Move stage"]')).toBeNull()
  })

  it('on a custom record, moves a set status from its picker, which names no M', async () => {
    const saved: Array<[string, unknown]> = []
    const moved = {
      ...phase,
      options: {
        options: [
          { id: 'live', label: 'Live', group: 'active' as const },
          { id: 'done', label: 'Done', group: 'closed' as const },
        ],
      },
    }
    const el = await mount(
      <Rail custom saved={saved} defs={[moved]} initial={{ phase: 'live' }} />,
    )
    expect(labels(el)).toEqual(['Phase'])
    expect(el.querySelector('[title*="Move stage"]')).toBeNull()
    await openPicker(el, 'Phase')
    await click(menuItem('Done'))
    expect(saved).toEqual([['phase', 'done']])
  })

  it('keeps a status read-only, naming M, where the record moves it by Move stage', async () => {
    const saved: Array<[string, unknown]> = []
    const el = await mount(
      <Rail saved={saved} defs={[phase]} initial={{ phase: 'live' }} />,
    )
    expect(el.querySelector('button[aria-label="Phase"]')).toBeNull()
    expect(
      el.querySelector('[title="Move stage from the record (M)"]')?.textContent,
    ).toBe('Live')
    expect(saved).toEqual([])
  })
})

describe('a status chip’s tooltip', () => {
  const phase: RegistryEntry = {
    slug: 'phase',
    name: 'Phase',
    type: 'status',
    isSystem: false,
    options: { options: [{ id: 'live', label: 'Live', group: 'active' }] },
  }

  it('names M on a deal’s cell, and nothing on a custom record’s', async () => {
    const deal = await mount(
      <ValueEditor
        def={phase}
        value="live"
        variant="cell"
        onSave={() => undefined}
      />,
    )
    expect(deal.querySelector('[title]')?.getAttribute('title')).toBe(
      'Move stage from the record (M)',
    )
    act(() => root?.unmount())
    const custom = await mount(
      <ValueEditor
        def={phase}
        value="live"
        variant="cell"
        statusEdit="read"
        onSave={() => undefined}
      />,
    )
    expect(custom.textContent).toBe('Live')
    expect(custom.querySelector('[title]')).toBeNull()
    expect(custom.querySelector('button')).toBeNull()
  })
})

describe('the attribute window’s Long text switch', () => {
  const attr = (attrType: EditableAttribute['type'], longText?: boolean) => ({
    id: `00000000-0000-4000-8000-0000000000${attrType === 'text' ? '01' : '02'}`,
    name: 'Thesis',
    slug: 'thesis',
    type: attrType,
    options: longText === undefined ? {} : { longText },
  })
  const longSwitch = () =>
    [...document.querySelectorAll('[role="switch"]')].find(
      (s) => s.textContent === 'Long text',
    )

  it('appears for a text attribute only, reading the stored flag', async () => {
    await mount(
      <AttributeDialog
        mode="edit"
        open
        attr={attr('text', true)}
        objectPlural="Companies"
        onSaved={() => undefined}
      />,
    )
    expect(longSwitch()?.getAttribute('aria-checked')).toBe('true')
    act(() => root?.unmount())
    await mount(
      <AttributeDialog
        mode="edit"
        open
        attr={attr('number')}
        objectPlural="Companies"
        onSaved={() => undefined}
      />,
    )
    expect(longSwitch()).toBeUndefined()
  })

  it('saves the switch as the attribute’s longText', async () => {
    await mount(
      <AttributeDialog
        mode="edit"
        open
        attr={attr('text')}
        objectPlural="Companies"
        onSaved={() => undefined}
      />,
    )
    const toggle = longSwitch()
    if (toggle === undefined) throw new Error('no switch')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await fire(toggle, new MouseEvent('click', { bubbles: true }))
    const form = document.querySelector('form')
    if (form === null) throw new Error('no form')
    await fire(form, new Event('submit', { bubbles: true, cancelable: true }))
    const sent = updateAttribute.mock.calls.at(-1)?.[0]
    expect(sent).toMatchObject({ data: { config: { longText: true } } })
  })
})

describe('renaming a person', () => {
  it('writes the name’s two parts from the head’s window', async () => {
    const saved: Array<unknown> = []
    await mount(
      <RenamePersonDialog
        open
        onOpenChange={() => undefined}
        first="Selvam"
        last="Raj"
        onSave={(name) => {
          saved.push(name)
          return Promise.resolve()
        }}
      />,
    )
    const first = document.querySelector<HTMLInputElement>('#rename-first')
    const last = document.querySelector<HTMLInputElement>('#rename-last')
    expect(first?.value).toBe('Selvam')
    expect(last?.value).toBe('Raj')
    const form = document.querySelector('form')
    if (form === null) throw new Error('no form')
    await fire(form, new Event('submit', { bubbles: true, cancelable: true }))
    expect(saved).toEqual([{ first_name: 'Selvam', last_name: 'Raj' }])
  })
})
