import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ClockProvider } from '#/components/clock'
import { NOTE_INSET } from '#/components/editor/note-column'
import { MENU_RULE, MoreMenu, menuLayout } from '#/components/ui/more-menu'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import { NoteHead, SaveWord } from './note-head'
import type { NoteData, SaveState } from './note-head'
import { NoteMoreMenu, noteMenuEntries } from './note-menu'
import { NoteRail, noteHistory } from './note-rail'
import { NoteSheet } from './note-sheet'
import type { NoteDeleteImpact } from '#/lib/notes/delete'

/**
 * The note page as its parts draw it: the record head in each of the meta
 * line's four states, the `···` in its order, the body card that is the
 * editor alone on the bone ground, and the label-lane rail on fixture notes
 * — plain, private, via a tool, replaced, unfiled. The moved controls run in a happy-dom `Window` on this
 * file's globals, against mocked server fns.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/notes/n1' })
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

const fns = vi.hoisted(() => ({
  setNoteKind: vi.fn(() => Promise.resolve()),
  setNoteVisibility: vi.fn(() => Promise.resolve()),
  saveNoteAsTemplate: vi.fn(() => Promise.resolve()),
  previewNoteDeletion: vi.fn((): Promise<NoteDeleteImpact> =>
    Promise.resolve({
      title: 'Flent thesis',
      blockedReason: null,
      unlinks: [],
    }),
  ),
  deleteNote: vi.fn(() => Promise.resolve()),
  fileNoteAgainst: vi.fn(() => Promise.resolve()),
  unfileNoteFrom: vi.fn(() => Promise.resolve()),
  tagIntoSpace: vi.fn(() => Promise.resolve()),
  untagFromSpace: vi.fn(() => Promise.resolve()),
  searchEntities: vi.fn(() =>
    Promise.resolve([
      { id: 'c9', name: 'Acme', kind: 'company', objectSlug: 'companies' },
    ]),
  ),
  listTemplates: vi.fn(() => Promise.resolve([])),
}))

const nav = vi.hoisted(() => ({
  navigate: vi.fn(() => Promise.resolve()),
  invalidate: vi.fn(() => Promise.resolve()),
}))

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    loading: vi.fn(),
  }),
)

vi.mock('#/lib/server-fns', () => fns)
vi.mock('sonner', () => ({ toast }))
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate: nav.invalidate }),
  useNavigate: () => nav.navigate,
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string
    params?: Record<string, string>
    children: ReactNode
  }) =>
    createElement(
      'a',
      {
        href: to.replace(/\$(\w+)/g, (_, k: string) => params?.[k] ?? ''),
        ...rest,
      },
      children,
    ),
}))

/** The instant the page was loaded at. */
const NOW = new Date(2026, 9, 26, 12, 0).toISOString()
/** A local instant in October 2026, so the printed time is the one written. */
const oct = (day: number, h = 14, m = 2) =>
  new Date(2026, 9, day, h, m).toISOString()

function fixture(over: Partial<NoteData> = {}): NoteData {
  return {
    id: 'n1',
    title: 'Flent thesis',
    bodyJson: null,
    kind: 'note',
    author: 'Anish Badri',
    createdAt: oct(13),
    updatedAt: oct(13),
    backlinks: [],
    mentions: [],
    spaces: [],
    filedAgainst: [],
    isPrivate: false,
    isMine: true,
    replacedBy: null,
    openIn: null,
    via: null,
    ...over,
  }
}

const VIA: Partial<NoteData> = {
  author: 'Priya Raman',
  via: { tool: 'Granola', author: 'Priya Raman' },
  openIn: { provider: 'Granola', url: 'https://granola.example/n/1' },
}

const REPLACED: Partial<NoteData> = {
  replacedBy: { id: 'n2', title: 'Flent thesis v2', at: oct(20, 9, 30) },
}

const noop = () => {}

function menu(kind: NoteData['kind'] = 'note') {
  return (
    <MoreMenu
      variant="head"
      label="this note"
      forceMenu
      items={noteMenuEntries({
        kind,
        busy: false,
        onKind: noop,
        onNewVersion: noop,
        onTemplate: noop,
        onCopyLink: noop,
        onDelete: noop,
      })}
    />
  )
}

function head(note: NoteData, saveState: SaveState = 'idle'): string {
  return renderToStaticMarkup(
    <ClockProvider now={NOW}>
      <NoteHead
        note={note}
        title={note.title}
        onTitleChange={noop}
        saveState={saveState}
        onRetry={noop}
        menu={menu(note.kind)}
      />
    </ClockProvider>,
  )
}

/** Parse static markup into a detached host, to query it. */
function dom(html: string): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = html
  return host
}

function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

describe('the head', () => {
  function check(note: NoteData) {
    const html = head(note)
    const root = dom(html)
    const header = root.querySelector('header')
    expect(header).not.toBeNull()
    // No back link, no Edit, Share or Delete button, no Segmented.
    expect(root.querySelector('a[href="/notes"]')).toBeNull()
    for (const b of root.querySelectorAll('button'))
      expect(text(b)).not.toMatch(/^(Edit|Share|Delete)/)
    expect(html).not.toContain('radiogroup')
    // Right of the title: the save word and the ···, nothing else.
    const actions = header?.querySelector('[data-head-actions]')
    expect(actions?.querySelector('[role="status"]')).not.toBeNull()
    expect(
      actions?.querySelectorAll('button').length,
      'the ··· is the only button',
    ).toBe(1)
    expect(
      actions?.querySelector('[aria-label="More for this note"]'),
    ).not.toBeNull()
    // The title is the editable name field, on the head's one line.
    expect(
      header?.querySelector('h1 input[aria-label="Note title"]'),
    ).not.toBeNull()
    return root
  }

  it('written here: the NOTE stamp alone and `Anish · 13 Oct 14:02`', () => {
    const root = check(fixture())
    const stamps = root.querySelectorAll('[data-stamp]')
    expect([...stamps].map(text)).toEqual(['Note'])
    const meta = root.querySelector('[data-note-meta]')
    expect(meta?.getAttribute('data-note-meta')).toBe('written')
    expect(text(meta)).toBe('Anish Badri · 13 Oct 14:02')
  })

  it('stamps the kind: NOTE, MEMO', () => {
    for (const [kind, word] of [
      ['note', 'Note'],
      ['memo', 'Memo'],
    ] as const) {
      const root = check(fixture({ kind }))
      expect(text(root.querySelector('[data-stamp="live"]'))).toBe(word)
    }
  })

  it('private: a second, outlined PRIVATE stamp and `■ Only you · 13 Oct 14:02`', () => {
    const root = check(fixture({ isPrivate: true }))
    const second = root.querySelector('[data-stamp="private"]')
    expect(text(second)).toBe('Private')
    expect(second?.className.split(' ')).toEqual(
      expect.arrayContaining(['stamp', 'stamp-outline']),
    )
    // Both stamps share one place, after the name.
    expect(second?.parentElement?.hasAttribute('data-head-stamps')).toBe(true)
    const meta = root.querySelector('[data-note-meta]')
    expect(meta?.getAttribute('data-note-meta')).toBe('private')
    expect(text(meta)).toBe('■ Only you · 13 Oct 14:02')
  })

  it('via a tool: `via Granola · Priya Raman · 13 Oct · Open in Granola ↗`', () => {
    const root = check(fixture(VIA))
    const meta = root.querySelector('[data-note-meta]')
    expect(meta?.getAttribute('data-note-meta')).toBe('via')
    expect(text(meta)).toBe(
      'via Granola · Priya Raman · 13 Oct · Open in Granola ↗',
    )
    expect(meta?.querySelector('a')?.getAttribute('href')).toBe(
      'https://granola.example/n/1',
    )
  })

  it('replaced: the title dims and the line ends on a link to the newer note', () => {
    const root = check(fixture(REPLACED))
    const meta = root.querySelector('[data-note-meta]')
    expect(meta?.getAttribute('data-note-meta')).toBe('replaced')
    expect(text(meta)).toBe('Anish Badri · 13 Oct 14:02 → Flent thesis v2 ›')
    expect(meta?.querySelector('a')?.getAttribute('href')).toBe('/notes/n2')
    expect(root.querySelector('h1')?.className).toContain('text-graphite')
    // No "Replaced by →" paragraph of its own.
    expect(text(root)).not.toContain('Replaced by')
  })

  it('says the save state in mono, and nothing before the first edit', () => {
    const word = (s: SaveState) =>
      text(dom(renderToStaticMarkup(<SaveWord state={s} onRetry={noop} />)))
    expect(word('idle')).toBe('')
    expect(word('dirty')).toBe('Unsaved changes')
    expect(word('saving')).toBe('Saving…')
    expect(word('saved')).toBe('Saved')
    expect(word('failed')).toBe('Not saved · Retry')
    expect(
      renderToStaticMarkup(<SaveWord state="saved" onRetry={noop} />),
    ).toMatch(/class="mono[^"]*" role="status"/)
  })

  it('says a failed save at once, in crimson, with Retry', () => {
    const quiet = dom(
      renderToStaticMarkup(<SaveWord state="saved" onRetry={noop} />),
    )
    expect(quiet.querySelector('[role="alert"]')).toBeNull()
    expect(quiet.querySelector('button')).toBeNull()

    const onRetry = vi.fn()
    mount(<SaveWord state="failed" onRetry={onRetry} />)
    const alert = document.querySelector('[role="alert"]')
    expect(text(alert)).toBe('Not saved · Retry')
    expect(alert?.className.split(' ')).toContain('text-destructive')
    // Its own node: the polite status stays mounted, empty, beside it.
    const status = document.querySelector('[role="status"]')
    expect(status?.getAttribute('aria-live')).toBe('polite')
    expect(text(status)).toBe('')
    expect(status?.contains(alert ?? null)).toBe(false)
    const retry = alert?.querySelector('button')
    expect(retry?.getAttribute('type')).toBe('button')
    click(retry)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})

describe('the body', () => {
  function sheet(): HTMLElement {
    const note = fixture({
      filedAgainst: [
        {
          id: 'c1',
          name: 'Flent',
          kind: 'company',
          objectSlug: 'companies',
          objectLabel: 'Company',
          objectIcon: null,
        },
      ],
    })
    return dom(
      renderToStaticMarkup(
        <ClockProvider now={NOW}>
          <NoteSheet
            head={
              <NoteHead
                note={note}
                title={note.title}
                onTitleChange={noop}
                saveState="idle"
                onRetry={noop}
                menu={menu()}
              />
            }
            editor={<div data-editor />}
            rail={<aside data-rail />}
          />
        </ClockProvider>,
      ),
    )
  }

  it('renders nothing between the title field and the editor', () => {
    const root = sheet()
    const body = root.querySelector('[data-note-body]')
    // The body column is the editor's wrapper, and the wrapper the editor.
    expect(body?.children).toHaveLength(1)
    expect(body?.firstElementChild?.className).toBe('prose-note')
    expect(body?.firstElementChild?.children).toHaveLength(1)
    expect(body?.querySelector('[data-editor]')).not.toBeNull()
    // The head holds the title, its meta line and the actions: no filing.
    const header = root.querySelector('header')
    expect(text(header)).not.toMatch(/Filed|Flent\b(?! thesis)/)
    expect(header?.querySelector('[data-chip]')).toBeNull()
  })

  it('stands the head on the 24px edge, and the body in one paper card on the bone ground', () => {
    const root = sheet()
    // The head is every record head: the page edge, no note inset.
    const headClasses = root.querySelector('header')?.className.split(' ')
    expect(headClasses).toContain('px-6')
    expect(headClasses).not.toContain(NOTE_INSET)
    expect(headClasses?.some((c) => /^(pl|ps)-/.test(c))).toBe(false)
    // Under it, the record body's ground: bone, the 12px gutter round it.
    const ground = root
      .querySelector('[data-note-ground]')
      ?.className.split(' ')
    expect(ground).toEqual(
      expect.arrayContaining(['bg-bone', 'p-3', 'gap-3', 'md:flex-row']),
    )
    // The card: paper in a 1px ink edge, the prose on its own gutter.
    const card = root.querySelector('[data-note-card]')
    expect(card?.className.split(' ')).toEqual(
      expect.arrayContaining(['border', 'border-hairline', 'bg-paper']),
    )
    const body = card?.querySelector('[data-note-body]')
    expect(body?.className.split(' ')).toEqual(
      expect.arrayContaining([NOTE_INSET, 'max-w-[72ch]']),
    )
    expect(body?.className).not.toMatch(/\bmx-auto\b/)
    // Nothing from the editor up to the page clips the floating sheets.
    for (
      let el: Element | null | undefined = body;
      el !== null && el !== undefined && el !== root;
      el = el.parentElement
    )
      expect(el.className).not.toMatch(/\boverflow-(hidden|clip)\b/)
  })
})

describe('prose-note', () => {
  const css = readFileSync(
    fileURLToPath(new URL('../../styles.css', import.meta.url)),
    'utf8',
  )
  /**
   * The body of the top-level rule whose selector is exactly `selector`,
   * not the last line of a selector list that ends in it.
   */
  function rule(selector: string): string {
    const opener = `${selector} {`
    let at = css.indexOf(`\n${opener}`)
    while (at > -1 && css[at - 1] === ',')
      at = css.indexOf(`\n${opener}`, at + 1)
    expect(at, selector).toBeGreaterThan(-1)
    return css.slice(at, css.indexOf('\n}', at))
  }

  it('steps its headings 20 / 17 / 15, sans medium, under the 28px serif title', () => {
    expect(rule('.prose-note .bn-editor h1')).toMatch(/font-size: 1\.25rem;/)
    expect(rule('.prose-note .bn-editor h2')).toMatch(/font-size: 1\.0625rem;/)
    expect(rule('.prose-note .bn-editor h3')).toMatch(/font-size: 0\.9375rem;/)
    const shared = rule(
      '.prose-note .bn-editor h1,\n.prose-note .bn-editor h2,\n.prose-note .bn-editor h3',
    )
    expect(shared).toMatch(/font-family: var\(--font-sans\);/)
    expect(shared).toMatch(/font-weight: 500;/)
    expect(rule('.prose-note .bn-editor')).toMatch(/font-size: 1\.0625rem;/)
    const title = css.slice(css.indexOf('@utility title-serif {'))
    expect(title.slice(0, title.indexOf('}'))).toMatch(/font-size: 1\.75rem;/)
  })
})

describe('the ··· entries', () => {
  const label = (e: MoreMenuEntry) =>
    e === MENU_RULE ? '—' : 'group' in e ? `[${e.group}]` : e.label

  it('runs KIND, a rule, the three verbs, a rule, Delete…', () => {
    const entries = noteMenuEntries({
      kind: 'memo',
      busy: false,
      onKind: noop,
      onNewVersion: noop,
      onTemplate: noop,
      onCopyLink: noop,
      onDelete: noop,
    })
    expect(menuLayout(entries).map(label)).toEqual([
      '[Kind]',
      'Note',
      'Memo',
      '—',
      'Save as new version',
      'Save as template…',
      'Copy link',
      '—',
      'Delete…',
    ])
    const checked = entries.flatMap((e) =>
      e !== MENU_RULE && 'checked' in e && e.checked ? [e.label] : [],
    )
    expect(checked).toEqual(['Memo'])
  })

  it('changes the kind on a row other than the checked one', () => {
    const onKind = vi.fn()
    const entries = noteMenuEntries({
      kind: 'note',
      busy: false,
      onKind,
      onNewVersion: noop,
      onTemplate: noop,
      onCopyLink: noop,
      onDelete: noop,
    })
    for (const e of entries)
      if (e !== MENU_RULE && 'checked' in e) e.onCheckedChange(true)
    expect(onKind.mock.calls).toEqual([['memo']])
  })
})

let mounted: Root | null = null

beforeEach(() => {
  for (const f of Object.values(fns)) f.mockClear()
  nav.navigate.mockClear()
  nav.invalidate.mockClear()
  toast.success.mockClear()
  toast.error.mockClear()
})

afterEach(() => {
  act(() => mounted?.unmount())
  mounted = null
  document.body.replaceChildren()
})

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

function mount(node: ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  mounted = createRoot(host)
  act(() => mounted?.render(<ClockProvider now={NOW}>{node}</ClockProvider>))
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error('nothing to click')
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('the ··· menu', () => {
  async function open() {
    const trigger = document.querySelector('[aria-label="More for this note"]')
    if (trigger === null) throw new Error('no ··· trigger')
    act(() => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
    })
    await settle()
  }

  function item(name: string): Element | undefined {
    return [
      ...document.querySelectorAll(
        '[role="menuitem"], [role="menuitemcheckbox"]',
      ),
    ].find((el) => text(el) === name)
  }

  const saveNewVersion = vi.fn((): Promise<string | null> =>
    Promise.resolve('n2'),
  )

  function mountMenu(kind: NoteData['kind'] = 'note') {
    mount(
      <NoteMoreMenu
        noteId="n1"
        title="Flent thesis"
        kind={kind}
        saveNewVersion={saveNewVersion}
      />,
    )
  }

  it('draws its rows in order, the current kind checked', async () => {
    mountMenu('memo')
    await open()
    const menuEl = document.querySelector('[role="menu"]')
    const rows = [...(menuEl?.children ?? [])].map((el) =>
      el.getAttribute('role') === 'separator' ? '—' : text(el),
    )
    expect(rows).toEqual([
      'Kind',
      'Note',
      'Memo',
      '—',
      'Save as new version',
      'Save as template…',
      'Copy link',
      '—',
      'Delete…',
    ])
    expect(item('Memo')?.getAttribute('aria-checked')).toBe('true')
    expect(item('Note')?.getAttribute('aria-checked')).toBe('false')
  })

  it('changes the kind through setNoteKind', async () => {
    mountMenu('note')
    await open()
    click(item('Memo'))
    await settle()
    expect(fns.setNoteKind).toHaveBeenCalledWith({
      data: { id: 'n1', kind: 'memo' },
    })
    expect(nav.invalidate).toHaveBeenCalled()
  })

  it('saves a new version through the page, and opens it', async () => {
    mountMenu()
    await open()
    click(item('Save as new version'))
    await settle()
    expect(saveNewVersion).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('New version saved')
    expect(nav.navigate).toHaveBeenCalledWith({
      to: '/notes/$noteId',
      params: { noteId: 'n2' },
      ignoreBlocker: true,
    })
  })

  it('makes no copy when the pending edit did not land', async () => {
    saveNewVersion.mockClear()
    saveNewVersion.mockResolvedValueOnce(null)
    mountMenu()
    await open()
    click(item('Save as new version'))
    await settle()
    expect(saveNewVersion).toHaveBeenCalledTimes(1)
    // The head's save word says it; no toast, no navigation.
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(nav.navigate).not.toHaveBeenCalled()
  })

  it('copies the page URL and says so', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    mountMenu()
    await open()
    click(item('Copy link'))
    await settle()
    expect(writeText).toHaveBeenCalledWith('http://localhost/notes/n1')
    expect(toast.success).toHaveBeenCalledWith('Link copied')
  })

  it('opens Save as template… and saves through saveNoteAsTemplate', async () => {
    mountMenu()
    await open()
    click(item('Save as template…'))
    await settle(50)
    const form = document.querySelector('[role="dialog"] form')
    expect(form).not.toBeNull()
    act(() => {
      form?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })
    await settle()
    expect(fns.saveNoteAsTemplate).toHaveBeenCalledWith({
      data: { noteId: 'n1', name: 'Flent thesis' },
    })
  })

  it('deletes through the confirm, then leaves for the list', async () => {
    mountMenu()
    await open()
    click(item('Delete…'))
    await settle(50)
    expect(fns.previewNoteDeletion).toHaveBeenCalledWith({
      data: { id: 'n1' },
    })
    const confirmButton = [
      ...document.querySelectorAll(
        '[role="alertdialog"] button, [role="dialog"] button',
      ),
    ].find((b) => text(b) === 'Delete')
    click(confirmButton)
    await settle()
    expect(fns.deleteNote).toHaveBeenCalledWith({ data: { id: 'n1' } })
    expect(nav.navigate).toHaveBeenCalledWith({
      to: '/notes',
      ignoreBlocker: true,
    })
  })

  async function deleteWindow() {
    mountMenu()
    await open()
    click(item('Delete…'))
    await settle(50)
    const win = document.querySelector('[role="alertdialog"], [role="dialog"]')
    if (win === null) throw new Error('no delete window')
    return win
  }

  it('says less in the delete window: linked to nothing', async () => {
    const win = await deleteWindow()
    expect(text(win)).toContain('Delete “Flent thesis”?')
    expect(text(win)).toContain('Can’t be undone.')
    expect(text(win)).not.toContain('no longer show on')
    expect(text(win)).not.toContain('go for good')
  })

  it('says less in the delete window: filed or mentioned somewhere', async () => {
    fns.previewNoteDeletion.mockResolvedValueOnce({
      title: 'Flent thesis',
      blockedReason: null,
      unlinks: [
        {
          name: 'Flent',
          meta: 'Company',
          kind: 'company',
          objectLabel: null,
          objectIcon: null,
          noteKind: null,
        },
      ],
    })
    const win = await deleteWindow()
    // The body, then the list it introduces.
    expect(text(win)).toContain(
      'Can’t be undone. It will no longer show on:FlentCompany',
    )
    expect(text(win)).not.toContain('keeps its own row')
  })
})

const FLENT = {
  id: 'c1',
  name: 'Flent',
  kind: 'company' as const,
  objectSlug: 'companies',
  objectLabel: 'Company',
  objectIcon: null,
}
const FUND = {
  id: 'f1',
  name: 'Seed Fund II',
  kind: 'custom' as const,
  objectSlug: 'funds',
  objectLabel: 'Fund',
  objectIcon: 'landmark',
}
const FINTECH = { id: 's1', name: 'Fintech', archived: false }
const SPACES = [
  { id: 's1', name: 'Fintech', parentId: null, companies: 4 },
  { id: 's2', name: 'Payments', parentId: 's1', companies: 2 },
]
const IC_PREP = {
  fromId: 'n9',
  name: 'IC prep',
  kind: 'note' as const,
  objectSlug: null,
  objectLabel: null,
  objectIcon: null,
  noteKind: 'memo' as const,
}

function rail(note: NoteData): HTMLElement {
  return dom(
    renderToStaticMarkup(
      <ClockProvider now={NOW}>
        <NoteRail note={note} allSpaces={SPACES} onPreview={noop} />
      </ClockProvider>,
    ),
  )
}

/** A value as the rail draws it: `[Company] Flent×`, its kind icon's name first. */
function value(el: Element): string {
  const kind = el.querySelector('[data-kind-icon]')?.getAttribute('aria-label')
  return kind === undefined || kind === null
    ? text(el)
    : `[${kind}] ${text(el)}`
}

/** A rail group's labels and its values, in order. */
function group(host: HTMLElement, name: string) {
  const el = host.querySelector(`[data-rail-section="${name}"]`)
  if (el === null) return null
  return {
    labels: [...el.querySelectorAll('[data-rail-label]')].map(text),
    values: [...el.querySelectorAll('[data-rail-value]')].map(value),
  }
}

describe('the rail', () => {
  it('is a label lane on the ground: sentence-case labels, no caps heads, no ink, pinned under the bar and the gutter', () => {
    const host = rail(
      fixture({
        filedAgainst: [FLENT],
        mentions: [{ ...FLENT, noteKind: null }],
        backlinks: [IC_PREP],
        updatedAt: oct(15, 10, 0),
      }),
    )
    expect([...host.querySelectorAll('[data-rail-label]')].map(text)).toEqual([
      'Filed under',
      'Mentions',
      'Mentioned in',
      'Visible to',
      'Written',
      'Edited',
    ])
    for (const label of host.querySelectorAll('[data-rail-label]'))
      expect(label.className.split(' ')).toEqual(
        expect.arrayContaining(['w-20', 'text-label', 'text-graphite']),
      )
    expect(host.querySelector('h2, .label-caps')).toBeNull()
    expect(host.innerHTML).not.toMatch(/border-hairline|bg-bone|bg-paper/)
    // One rule under each group but the last; none between a group's values.
    for (const g of host.querySelectorAll('[data-rail-section]'))
      expect(g.className.split(' ')).toEqual(
        expect.arrayContaining(['border-b', 'border-rule', 'last:border-b-0']),
      )
    for (const v of host.querySelectorAll('[data-rail-value]'))
      expect(v.className).not.toMatch(/\bborder/)
    const aside = host.querySelector('aside')?.className.split(' ')
    expect(aside).toEqual(
      expect.arrayContaining([
        'px-3',
        'md:sticky',
        'md:top-15',
        'md:max-h-[calc(100dvh-4.5rem)]',
        'md:self-start',
        'md:overflow-y-auto',
      ]),
    )
    expect(aside?.some((c) => /^(bg|border)/.test(c))).toBe(false)
  })

  it('Filed under: records then spaces, each led by its kind icon, no kind word, ending + File under…', () => {
    const filedRail = rail(
      fixture({ filedAgainst: [FLENT, FUND], spaces: [FINTECH] }),
    )
    expect(group(filedRail, 'filed-on')).toEqual({
      labels: ['Filed under'],
      values: [
        '[Company] Flent×',
        '[Fund] Seed Fund II×',
        '[Space] Fintech×',
        '+File under…',
      ],
    })
    const section = filedRail.querySelector('[data-rail-section="filed-on"]')
    expect(text(section)).not.toMatch(/company|fund|space/)
    // Graphite, with the word as its tooltip; a custom record wears its
    // object's own glyph.
    const flent = section?.querySelector('[data-kind-icon="company"]')
    expect(flent?.getAttribute('title')).toBe('Company')
    expect(flent?.getAttribute('role')).toBe('img')
    expect(flent?.className).toContain('text-graphite')
    expect(flent?.querySelector('[data-icon="building"]')).not.toBeNull()
    expect(
      section?.querySelector('[data-kind-icon="custom"] [data-icon="finance"]'),
    ).not.toBeNull()
    expect(
      section?.querySelector('[data-kind-icon="space"] [data-icon="layers"]'),
    ).not.toBeNull()
    expect(section?.querySelector('a')?.getAttribute('href')).toBe(
      '/companies/c1',
    )
    expect(filedRail.querySelector('a[href="/o/funds/f1"]')).not.toBeNull()
    expect(filedRail.querySelector('a[href="/spaces/s1"]')).not.toBeNull()
  })

  it('Filed under keeps an archived space: its name graphite, the state word after it', () => {
    const host = rail(
      fixture({
        spaces: [FINTECH, { id: 's9', name: 'Harbour', archived: true }],
      }),
    )
    expect(group(host, 'filed-on')?.values).toEqual([
      '[Space] Fintech×',
      '[Space] Harbourarchived×',
      '+File under…',
    ])
    expect(host.querySelector('a[href="/spaces/s1"]')?.className).toContain(
      'text-foreground',
    )
    expect(host.querySelector('a[href="/spaces/s9"]')?.className).toContain(
      'text-graphite',
    )
  })

  it('Filed under with nothing filed: Unfiled, then + File under…', () => {
    expect(group(rail(fixture()), 'filed-on')).toEqual({
      labels: ['Filed under'],
      values: ['Unfiled', '+File under…'],
    })
  })

  it('Mentions and Mentioned in only when they hold something, a note by its own kind', () => {
    const plain = rail(fixture())
    expect(group(plain, 'mentions')).toBeNull()
    expect(group(plain, 'mentioned-in')).toBeNull()
    const linked = rail(
      fixture({
        mentions: [{ ...FLENT, noteKind: null }],
        backlinks: [IC_PREP],
      }),
    )
    expect(group(linked, 'mentions')).toEqual({
      labels: ['Mentions'],
      values: ['[Company] Flent'],
    })
    expect(group(linked, 'mentioned-in')).toEqual({
      labels: ['Mentioned in'],
      values: ['[Memo] IC prep'],
    })
    expect(
      linked.querySelector(
        '[data-rail-section="mentioned-in"] [data-note-kind="memo"]',
      ),
    ).not.toBeNull()
    expect(linked.querySelector('a[href="/notes/n9"]')).not.toBeNull()
  })

  it('Visible to: Workspace or Only you, the switch beside the word for the author alone', () => {
    const mine = rail(fixture())
    expect(group(mine, 'visibility')).toEqual({
      labels: ['Visible to'],
      values: ['Workspace'],
    })
    const sw = mine.querySelector(
      '[data-rail-section="visibility"] [role="switch"]',
    )
    expect(sw?.getAttribute('aria-checked')).toBe('true')
    expect(text(sw)).toBe('Workspace')
    const theirs = rail(fixture({ isMine: false }))
    expect(theirs.querySelector('[role="switch"]')).toBeNull()
    expect(group(theirs, 'visibility')?.values).toEqual(['Workspace'])
    const secret = rail(fixture({ isPrivate: true }))
    expect(
      secret
        .querySelector('[data-rail-section="visibility"] [role="switch"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(group(secret, 'visibility')?.values).toEqual(['Only you'])
  })

  it('Written and Edited: two rows, the day and who, then the day of the last edit', () => {
    const history = (note: NoteData) => group(rail(note), 'history')
    expect(history(fixture())).toEqual({
      labels: ['Written'],
      values: ['13 Oct · Anish Badri'],
    })
    // Saved inside the first minute is the writing, not an edit.
    expect(history(fixture({ updatedAt: oct(13, 14, 2) }))?.labels).toEqual([
      'Written',
    ])
    expect(history(fixture({ updatedAt: oct(15, 10, 0) }))).toEqual({
      labels: ['Written', 'Edited'],
      values: ['13 Oct · Anish Badri', '15 Oct'],
    })
    // Where it landed from and what replaced it are the head's meta line.
    expect(history(fixture(VIA))).toEqual({
      labels: ['Written'],
      values: ['13 Oct · Priya Raman'],
    })
    expect(
      history(fixture({ ...REPLACED, updatedAt: oct(15, 10, 0) }))?.labels,
    ).toEqual(['Written', 'Edited'])
    // No kind change is logged, so none is shown.
    expect(noteHistory(fixture({ kind: 'memo' })).map((h) => h.event)).toEqual([
      'Written',
    ])
  })
})

describe('the rail’s controls', () => {
  function mountRail(note: NoteData) {
    mount(<NoteRail note={note} allSpaces={SPACES} onPreview={noop} />)
  }

  it('unfiles a record through unfileNoteFrom', async () => {
    mountRail(fixture({ filedAgainst: [FLENT] }))
    click(document.querySelector('[aria-label="Unfile from Flent"]'))
    await settle()
    expect(fns.unfileNoteFrom).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c1' },
    })
    expect(nav.invalidate).toHaveBeenCalled()
  })

  it('unfiles a space through untagFromSpace', async () => {
    mountRail(fixture({ spaces: [FINTECH] }))
    click(document.querySelector('[aria-label="Unfile from Fintech"]'))
    await settle()
    expect(fns.untagFromSpace).toHaveBeenCalledWith({
      data: { entityId: 'n1', spaceId: 's1' },
    })
  })

  it('files under a space from + File under…, offered before anything is typed', async () => {
    mountRail(fixture({ spaces: [FINTECH] }))
    const add = [...document.querySelectorAll('button')].find(
      (b) => text(b) === '+File under…',
    )
    click(add)
    await settle(200)
    const options = [...document.querySelectorAll('[role="option"]')]
    // Fintech is already filed; its child is offered by its path, led by
    // its kind icon rather than a trailing word.
    expect(options.map(value)).toEqual(['[Space] Fintech › Payments'])
    act(() => {
      options[0]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await settle()
    expect(fns.tagIntoSpace).toHaveBeenCalledWith({
      data: { entityId: 'n1', spaceId: 's2' },
    })
    expect(fns.searchEntities).not.toHaveBeenCalled()
  })

  it('files on a record found by search from the same picker', async () => {
    mountRail(fixture())
    const add = [...document.querySelectorAll('button')].find(
      (b) => text(b) === '+File under…',
    )
    click(add)
    await settle()
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="File under a record or space"]',
    )
    if (input === null) throw new Error('no picker field')
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'acme')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle(200)
    expect(fns.searchEntities).toHaveBeenCalledWith({
      data: { q: 'acme', kinds: ['company', 'person', 'deal', 'custom'] },
    })
    const acme = [...document.querySelectorAll('[role="option"]')].find(
      (o) => value(o) === '[Company] Acme',
    )
    expect(acme).toBeDefined()
    act(() => {
      acme?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await settle()
    expect(fns.fileNoteAgainst).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c9' },
    })
  })

  it('makes the note private from the switch, for its author', async () => {
    mountRail(fixture())
    click(document.querySelector('[role="switch"]'))
    await settle()
    expect(fns.setNoteVisibility).toHaveBeenCalledWith({
      data: { id: 'n1', visibility: 'private' },
    })
    expect(
      text(
        document.querySelector(
          '[data-rail-section="visibility"] [data-rail-value]',
        ),
      ),
    ).toBe('Only you')
  })
})
