import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ValueEditor } from './value-editor'
import type { RegistryEntry } from './value-editor'

await vi.hoisted(async () => {
  const { installHappyGlobals } = await import('#/test/happy-globals')
  installHappyGlobals()
})

const toasts = vi.hoisted(() => {
  type Action = { label: string; onClick: () => void }
  const shown: Array<{ message: string; action?: Action | undefined }> = []
  const toast = Object.assign(
    (message: string, opts?: { action?: Action }) => {
      shown.push({ message, action: opts?.action })
    },
    { error: (message: string) => shown.push({ message }) },
  )
  return { shown, toast }
})
vi.mock('sonner', () => ({ toast: toasts.toast }))

/**
 * Money reads as money, not `150000`: a currency cell must not fall through
 * to the plain text editor. The system `value` attribute and a user-made
 * currency attribute go through the same cell, so both are pinned here, in
 * both variants.
 */

const dealValue: RegistryEntry = {
  id: '00000000-0000-4000-8000-00000000000a',
  slug: 'value',
  name: 'Value',
  type: 'currency',
  isSystem: true,
  options: { code: 'USD' },
}

const ticketEur: RegistryEntry = {
  id: '00000000-0000-4000-8000-00000000000b',
  slug: 'ticket',
  name: 'Ticket',
  type: 'currency',
  isSystem: false,
  options: { code: 'EUR' },
}

function inputValue(
  def: RegistryEntry,
  value: unknown,
  variant: 'cell' | 'field',
) {
  const html = renderToStaticMarkup(
    <ValueEditor def={def} value={value} variant={variant} onSave={() => {}} />,
  )
  const m = /<input[^>]*\svalue="([^"]*)"/.exec(html)
  return { html, value: m?.[1] }
}

describe('ValueEditor — currency at rest', () => {
  it('prints the seeded deal Value as dollars, in a cell and in a field', () => {
    for (const variant of ['cell', 'field'] as const) {
      const { value, html } = inputValue(dealValue, 150000, variant)
      expect(value).toBe('$150,000')
      // At rest it is text; a number input could not hold "$150,000".
      expect(html).toContain('type="text"')
    }
  })

  it('prints a user-made currency attribute in its own currency', () => {
    expect(inputValue(ticketEur, 125000, 'cell').value).toBe('€125,000')
  })

  it('leaves an empty value empty, under the empty dash', () => {
    expect(inputValue(dealValue, null, 'cell').value).toBe('')
  })

  it('does not touch a plain number without a precision', () => {
    const founded: RegistryEntry = {
      slug: 'founded',
      name: 'Founded',
      type: 'number',
      isSystem: false,
      options: {},
    }
    expect(inputValue(founded, 1987, 'cell').value).toBe('1987')
  })
})

describe('ValueEditor — a person’s emails', () => {
  const emails: RegistryEntry = {
    slug: 'emails',
    name: 'Emails',
    type: 'email',
    isSystem: true,
    options: { multi: true, identityKey: 'email' },
  }
  const render = (def: RegistryEntry, value: Array<string>) =>
    renderToStaticMarkup(
      <ValueEditor def={def} value={value} variant="field" onSave={() => {}} />,
    )

  it('marks a role address as a shared inbox, and only that one', () => {
    const html = render(emails, ['info@acme.example', 'jane@acme.example'])
    expect(html).toContain('info@acme.example')
    expect(html.match(/shared inbox/g)).toHaveLength(1)
  })

  it('shows every email in a property row, each whole in its title, with no +N', () => {
    const html = render(emails, ['jane@acme.example', 'info@acme.example'])
    expect(html).toContain('title="jane@acme.example"')
    expect(html).toContain('title="info@acme.example"')
    expect(html).not.toContain('+1</span>')
  })

  it('leaves the mark off an email attribute that is not identity', () => {
    const plain: RegistryEntry = {
      ...emails,
      slug: 'billing',
      isSystem: false,
      options: { multi: true },
    }
    expect(render(plain, ['info@acme.example'])).not.toContain('shared inbox')
  })
})

const phone = (multi: boolean): RegistryEntry => ({
  slug: 'phone',
  name: 'Phone',
  type: 'phone',
  isSystem: true,
  options: multi ? { multi: true } : {},
})

describe('ValueEditor — phone (D67)', () => {
  it('reads a stored E.164 number grouped', () => {
    expect(inputValue(phone(false), '+14155550100', 'field').value).toBe(
      '+1 415 555 0100',
    )
  })

  it('a multi phone shows every number in a field, the first and +N in a cell', () => {
    const numbers = ['+919845012345', '+14155550100']
    const field = renderToStaticMarkup(
      <ValueEditor
        def={phone(true)}
        value={numbers}
        variant="field"
        onSave={() => {}}
      />,
    )
    expect(field).toContain('+91 98450 12345')
    expect(field).toContain('+1 415 555 0100')
    const cell = renderToStaticMarkup(
      <ValueEditor
        def={phone(true)}
        value={numbers}
        variant="cell"
        onSave={() => {}}
      />,
    )
    expect(cell).toContain('+91 98450 12345')
    expect(cell).not.toContain('+1 415 555 0100')
    expect(cell).toContain('+1</span>')
  })
})

/**
 * A multi-select in a property row shows every chip and grows past the 32px
 * box when they wrap; a table cell keeps its one line and clips.
 */
describe('ValueEditor — multi-select chips', () => {
  const tags: RegistryEntry = {
    id: '00000000-0000-4000-8000-00000000000c',
    slug: 'sectors',
    name: 'Sectors',
    type: 'multi_select',
    isSystem: false,
    options: {
      options: [
        { id: 'a', label: 'Aerospace' },
        { id: 'b', label: 'Defence autonomy' },
        { id: 'c', label: 'Industrial' },
      ],
    },
  }
  const trigger = (variant: 'cell' | 'field') => {
    const html = renderToStaticMarkup(
      <ValueEditor
        def={tags}
        value={['a', 'b', 'c']}
        variant={variant}
        onSave={() => {}}
      />,
    )
    return /<button[^>]*aria-label="Sectors"[^>]*>/.exec(html)?.[0] ?? ''
  }

  it('lets a property row grow: the box has a 32px floor, not a height', () => {
    const field = trigger('field')
    expect(field).toContain('min-h-8')
    expect(field).toContain('h-auto')
    expect(field).not.toMatch(/[\s"]h-8[\s"]/)
  })

  it('keeps a table cell to its line', () => {
    expect(trigger('cell')).toContain('h-full')
  })
})

describe('ValueEditor — an empty cell', () => {
  const def = (type: string): RegistryEntry => ({
    slug: type,
    name: type,
    type,
    isSystem: false,
    options: type === 'currency' ? { code: 'USD' } : {},
  })
  const cell = (type: string) =>
    renderToStaticMarkup(
      <ValueEditor
        def={def(type)}
        value={null}
        variant="cell"
        onSave={() => {}}
      />,
    )
  /** The one dash an empty cell prints. */
  const dashOf = (html: string) => {
    const m = /<span data-empty-dash[^>]*>—<\/span>/.exec(html)
    if (m === null) throw new Error(`no empty dash in ${html}`)
    return m[0]
  }

  it('prints the same sans graphite dash whatever the face of the cell', () => {
    const dashes = [
      'date',
      'number',
      'currency',
      'rating',
      'text',
      'select',
    ].map((type) => dashOf(cell(type)))
    expect(new Set(dashes).size).toBe(1)
    expect(dashes[0]).toContain('font-sans')
    expect(dashes[0]).toContain('text-graphite')
    expect(dashes[0]).not.toContain('mono')
  })

  it('prints no placeholder, which would take the mono face of a figure', () => {
    for (const type of ['number', 'currency', 'text'])
      expect(cell(type)).not.toContain('placeholder')
  })

  it('right-aligns a date in a cell, under its head', () => {
    const html = cell('date')
    const button = /<button[^>]*class="([^"]*)"/.exec(html)?.[1] ?? ''
    expect(button.split(' ')).toContain('numeric')
    expect(button.split(' ')).not.toContain('text-left')
  })
})

/**
 * A domain row reads and copies; only its Remove takes it away, and the
 * toast's Undo writes it back where it was. Mounted in happy-dom, through
 * Radix, over a host that stores each write the way the rail does.
 */
describe('ValueEditor — a multi-value row', () => {
  const domains: RegistryEntry = {
    slug: 'domains',
    name: 'Domains',
    type: 'domain',
    isSystem: true,
    options: { multi: true, identityKey: 'domain' },
  }
  const saves: Array<unknown> = []
  const writeText = vi.fn((_text: string) => Promise.resolve())
  let root: Root | null = null

  afterEach(() => {
    act(() => root?.unmount())
    root = null
    document.body.replaceChildren()
    saves.length = 0
    toasts.shown.length = 0
    writeText.mockClear()
  })

  function Host() {
    const [value, setValue] = useState<unknown>(['peakh2.com', 'peakh2.io'])
    return (
      <ValueEditor
        def={domains}
        value={value}
        variant="field"
        onSave={(next) => {
          saves.push(next)
          setValue(next)
        }}
      />
    )
  }

  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })

  async function openEditor() {
    Reflect.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const host = document.createElement('div')
    document.body.append(host)
    act(() => {
      root = createRoot(host)
      root.render(<Host />)
    })
    const trigger = document.querySelector('button[aria-label="Domains"]')
    if (trigger === null) throw new Error('no trigger')
    act(() => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
    })
    await settle()
  }

  const rows = () =>
    [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(
      (el) => el.textContent.trim(),
    )

  function press(label: string) {
    const el = document.querySelector(`[aria-label="${label}"]`)
    if (!(el instanceof HTMLElement)) throw new Error(`no ${label}`)
    act(() => el.click())
  }

  it('copies a value clicked in its row and keeps it', async () => {
    await openEditor()
    const value = [
      ...document.querySelectorAll('[role="menuitem"] .mono'),
    ].find((el) => el.textContent === 'peakh2.com')
    if (!(value instanceof HTMLElement)) throw new Error('no row')
    act(() => value.click())
    await settle()
    expect(writeText).toHaveBeenCalledWith('peakh2.com')
    expect(saves).toEqual([])
    expect(rows()).toEqual(['peakh2.com', 'peakh2.io', 'Add domain'])
    expect(document.body.textContent).toContain('Copied')
  })

  it('removes a value from its Remove, and Undo puts it back first', async () => {
    await openEditor()
    press('Remove peakh2.com')
    expect(saves).toEqual([['peakh2.io']])
    expect(rows()).toEqual(['peakh2.io', 'Add domain'])
    expect(writeText).not.toHaveBeenCalled()

    const toast = toasts.shown.at(-1)
    expect(toast?.message).toBe('Removed peakh2.com')
    expect(toast?.action?.label).toBe('Undo')
    act(() => toast?.action?.onClick())
    expect(saves.at(-1)).toEqual(['peakh2.com', 'peakh2.io'])
    expect(rows()).toEqual(['peakh2.com', 'peakh2.io', 'Add domain'])
  })
})
