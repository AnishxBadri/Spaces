import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ClockProvider } from '#/components/clock'
import { MENU_RULE, MoreMenu, menuLayout } from '#/components/ui/more-menu'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import {
  NoteBar,
  NoteByline,
  NoteLetterhead,
  NoteTitleField,
  SaveWord,
  noteEditedAt,
} from './note-head'
import type { NoteData, NoteKind, SaveState } from './note-head'
import {
  NoteKindStamp,
  NoteMoreMenu,
  noteMenuEntries,
  useNoteKind,
} from './note-menu'
import { NotePageFrame } from './note-page-frame'
import { NoteRail } from './note-rail'
import { NoteSheet } from './note-sheet'
import type { NoteDeleteImpact } from '#/lib/notes/delete'
import type { FileUnderOptions } from '#/lib/documents/file-under-writes'
import { noteHeadings } from '#/lib/notes/outline'
import type { Json } from '@spaces/core/json'

/**
 * The note page as its parts draw it: the one bar, the sheet with its
 * letterhead in each of the byline's states, the margin's section numbers,
 * the `···` in its order, and the rail on fixture notes — plain,
 * private, via a tool, replaced, unfiled. The moved controls run in a
 * happy-dom `Window` on this file's globals, against mocked server fns.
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
      leaves: [],
    }),
  ),
  deleteNote: vi.fn(() => Promise.resolve()),
  fileNoteAgainst: vi.fn(() => Promise.resolve()),
  unfileNoteFrom: vi.fn(() => Promise.resolve()),
  tagIntoSpace: vi.fn(() => Promise.resolve()),
  untagFromSpace: vi.fn(() => Promise.resolve()),
  getNoteFileUnderOptions: vi.fn((): Promise<FileUnderOptions> =>
    Promise.resolve({ filed: [], bands: [] }),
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

function bar(saveState: SaveState = 'idle'): string {
  return renderToStaticMarkup(
    <ClockProvider now={NOW}>
      <NoteBar
        saveState={saveState}
        onRetry={noop}
        onAsk={noop}
        menu={menu()}
      />
    </ClockProvider>,
  )
}

/** The memo's stamp as the page wires it: the kind menu on the page's kind. */
function KindStamp({ kind }: { kind: NoteKind }) {
  return <NoteKindStamp kind={useNoteKind('n1', kind)} />
}

function Letterhead({ note }: { note: NoteData }) {
  return (
    <NoteLetterhead
      stamp={note.kind === 'memo' ? <KindStamp kind={note.kind} /> : null}
      writtenAt={note.createdAt}
      title={<NoteTitleField value={note.title} onChange={noop} />}
      byline={<NoteByline note={note} />}
      replaced={note.replacedBy !== null}
    />
  )
}

function letterhead(note: NoteData): string {
  return renderToStaticMarkup(
    <ClockProvider now={NOW}>
      <Letterhead note={note} />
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

describe('the bar', () => {
  it('holds `‹ Notes` at the left; the save word, Ask and the ··· at the right', () => {
    const root = dom(bar())
    const header = root.querySelector('header')
    expect(header?.className.split(' ')).toEqual(
      expect.arrayContaining(['h-12', 'px-6', 'md:sticky', 'md:top-0']),
    )
    expect(text(header?.querySelector('a[href="/notes"]'))).toBe('Notes')
    // No title on the bar: the letterhead holds it.
    expect(header?.querySelector('h1, input')).toBeNull()
    const actions = header?.querySelector('[data-head-actions]')
    expect(actions?.querySelector('[role="status"]')).not.toBeNull()
    const buttons = [...(actions?.querySelectorAll('button') ?? [])]
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Ask about this',
      'More for this note',
    ])
    // Ask is the icon-only cell: its words are the tooltip's.
    expect(text(buttons[0])).toBe('')
    expect(buttons[0]?.hasAttribute('data-ask-button')).toBe(true)
  })

  it('opens Ask from the star cell', () => {
    const onAsk = vi.fn()
    mount(<NoteBar saveState="idle" onRetry={noop} onAsk={onAsk} menu={null} />)
    click(document.querySelector('[aria-label="Ask about this"]'))
    expect(onAsk).toHaveBeenCalledTimes(1)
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

describe('the letterhead', () => {
  it('a plain note: the date alone, the title, `Anish Badri 13 Oct 14:02`', () => {
    const root = dom(letterhead(fixture()))
    expect(root.querySelector('[data-kind-stamp], [data-stamp]')).toBeNull()
    expect(text(root.querySelector('[data-letterhead-date]'))).toBe(
      '13 Oct 2026',
    )
    expect(
      root.querySelector('h1 input[aria-label="Note title"]'),
    ).not.toBeNull()
    const byline = root.querySelector('[data-note-byline]')
    expect(byline?.getAttribute('data-note-byline')).toBe('written')
    expect(text(byline)).toBe('Anish Badri 13 Oct 14:02')
    // Nothing printed under the note: no word count, no section count.
    expect(text(root)).not.toMatch(/\bwords?\b|\bsections?\b/)
  })

  it('a memo: the solid MEMO ⌄ stamp, which is the kind menu, then the date', () => {
    const root = dom(letterhead(fixture({ kind: 'memo' })))
    const stamp = root.querySelector('[data-kind-stamp]')
    expect(text(stamp)).toBe('Memo')
    expect(stamp?.getAttribute('aria-label')).toBe('Kind: Memo')
    expect(stamp?.className.split(' ')).toContain('stamp')
    expect(
      stamp?.nextElementSibling?.hasAttribute('data-letterhead-date'),
    ).toBe(true)
  })

  it('changes the kind from the stamp through setNoteKind', async () => {
    mount(<KindStamp kind="memo" />)
    const trigger = document.querySelector('[data-kind-stamp]')
    act(() => {
      trigger?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
    })
    await settle()
    const note = [...document.querySelectorAll('[role="menuitemcheckbox"]')]
    expect(note.map(text)).toEqual(['Note', 'Memo'])
    click(note[0])
    await settle()
    expect(fns.setNoteKind).toHaveBeenCalledWith({
      data: { id: 'n1', kind: 'note' },
    })
  })

  it('private: no stamp of its own, and the byline names the author', () => {
    const root = dom(letterhead(fixture({ isPrivate: true })))
    expect(root.querySelector('[data-stamp="private"]')).toBeNull()
    expect(text(root)).not.toMatch(/Private|Only you/)
    expect(text(root.querySelector('[data-note-byline]'))).toBe(
      'Anish Badri 13 Oct 14:02',
    )
  })

  it('via a tool: `via Granola · Priya Raman · 13 Oct · Open in Granola ↗`', () => {
    const byline = dom(letterhead(fixture(VIA))).querySelector(
      '[data-note-byline]',
    )
    expect(byline?.getAttribute('data-note-byline')).toBe('via')
    expect(text(byline)).toBe(
      'via Granola · Priya Raman · 13 Oct · Open in Granola ↗',
    )
    expect(byline?.querySelector('a')?.getAttribute('href')).toBe(
      'https://granola.example/n/1',
    )
  })

  it('edited: `edited <day>` once an edit lands past the first minute', () => {
    const byline = (note: NoteData) =>
      text(dom(letterhead(note)).querySelector('[data-note-byline]'))
    // Saved inside the first minute is the writing, not an edit.
    expect(byline(fixture({ updatedAt: oct(13, 14, 2) }))).toBe(
      'Anish Badri 13 Oct 14:02',
    )
    expect(byline(fixture({ updatedAt: oct(15, 10, 0) }))).toBe(
      'Anish Badri 13 Oct 14:02 · edited 15 Oct',
    )
    expect(noteEditedAt(fixture())).toBeNull()
    expect(noteEditedAt(fixture({ updatedAt: oct(15, 10, 0) }))).toBe(
      oct(15, 10, 0),
    )
  })

  it('replaced: the title dims and the byline ends on a link to the newer note', () => {
    const root = dom(letterhead(fixture(REPLACED)))
    const byline = root.querySelector('[data-note-byline]')
    expect(byline?.getAttribute('data-note-byline')).toBe('replaced')
    expect(text(byline)).toBe('Anish Badri 13 Oct 14:02 → Flent thesis v2 ›')
    expect(byline?.querySelector('a')?.getAttribute('href')).toBe('/notes/n2')
    expect(root.querySelector('h1')?.className).toContain('text-graphite')
    expect(text(root)).not.toContain('Replaced by')
  })
})

describe('the sheet', () => {
  function page(
    note: NoteData,
    { shadow = true }: { shadow?: boolean } = {},
  ): HTMLElement {
    return dom(
      renderToStaticMarkup(
        <ClockProvider now={NOW}>
          <NotePageFrame
            bar={
              <NoteBar
                saveState="idle"
                onRetry={noop}
                onAsk={noop}
                menu={menu()}
              />
            }
            sheet={
              <NoteSheet
                head={<Letterhead note={note} />}
                rule={note.kind === 'memo' ? 'double' : 'single'}
                editor={<div data-editor />}
                shadow={shadow}
              />
            }
            rail={<aside data-rail />}
          />
        </ClockProvider>,
      ),
    )
  }

  const FILED = fixture({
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

  it('renders nothing between the closing rule and the editor', () => {
    const root = page(FILED)
    const column = root.querySelector('[data-sheet-text]')
    expect(column?.children).toHaveLength(1)
    expect(column?.firstElementChild?.className).toBe('prose-note')
    expect(column?.firstElementChild?.children).toHaveLength(1)
    expect(column?.querySelector('[data-editor]')).not.toBeNull()
    // The letterhead holds the title and its byline: no filing.
    const head = root.querySelector('[data-letterhead]')
    expect(text(head)).not.toMatch(/Filed|Flent\b(?! thesis)/)
    expect(head?.querySelector('[data-chip]')).toBeNull()
  })

  it('is paper in an ink outline beside the rail, a pine rule 64px in, casting the pine shadow', () => {
    const root = page(FILED)
    // The record body's ground: bone, the 12px gutter round it.
    expect(
      root.querySelector('[data-note-ground]')?.className.split(' '),
    ).toEqual(
      expect.arrayContaining(['bg-bone', 'p-3', 'gap-3', 'md:flex-row']),
    )
    const paper = root.querySelector('[data-sheet-paper]')
    expect(paper?.className.split(' ')).toEqual(
      expect.arrayContaining(['border', 'border-hairline', 'bg-paper']),
    )
    expect(
      root.querySelector('[data-sheet-rule]')?.className.split(' '),
    ).toEqual(expect.arrayContaining(['w-16', 'border-r', 'border-primary']))
    expect(root.querySelector('[data-sheet-shadow]')).not.toBeNull()
    expect(
      page(FILED, { shadow: false }).querySelector('[data-sheet-shadow]'),
    ).toBeNull()
    // The bar is the page's one head, on the 24px edge.
    expect(root.querySelectorAll('header')).toHaveLength(1)
    // Nothing from the editor up to the page clips the floating sheets.
    for (
      let el: Element | null = root.querySelector('[data-editor]');
      el !== null && el !== root;
      el = el.parentElement
    )
      expect(el.className).not.toMatch(/\boverflow-(hidden|clip)\b/)
  })

  it('closes the head with a double ink rule on a memo, a single one on a note', () => {
    const close = (kind: NoteKind) =>
      page(fixture({ kind })).querySelector('[data-sheet-close]')
    expect(close('memo')?.getAttribute('data-sheet-close')).toBe('double')
    expect(close('memo')?.className.split(' ')).toEqual(
      expect.arrayContaining(['border-t', 'border-b', 'border-hairline']),
    )
    expect(close('note')?.getAttribute('data-sheet-close')).toBe('single')
    expect(close('note')?.className.split(' ')).not.toContain('border-b')
  })
})

describe('the margin’s section numbers', () => {
  const heading = (id: string, words: string, children: Array<Json> = []) => ({
    id,
    type: 'heading',
    props: { level: 2 },
    content: [{ type: 'text', text: words, styles: {} }],
    children,
  })
  const para = (id: string) => ({
    id,
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: 'Body', styles: {} }],
    children: [],
  })

  it('numbers every heading in reading order, from the document', () => {
    const delivery = heading('h2', 'Delivery', [heading('h3', 'Trials')])
    const body = [para('p1'), heading('h1', 'References'), para('p2'), delivery]
    expect(
      noteHeadings(body).map((h) => [h.number, h.id, h.text, h.level]),
    ).toEqual([
      [1, 'h1', 'References', 2],
      [2, 'h2', 'Delivery', 2],
      [3, 'h3', 'Trials', 2],
    ])
    // Removing one renumbers what follows; adding one does too.
    expect(
      noteHeadings([para('p1'), para('p2'), delivery]).map((h) => [
        h.number,
        h.id,
      ]),
    ).toEqual([
      [1, 'h2'],
      [2, 'h3'],
    ])
    expect(
      noteHeadings([heading('h0', 'Thesis'), ...body]).map((h) => h.number),
    ).toEqual([1, 2, 3, 4])
  })

  it('stands each number in the margin beside its heading, and none on a plain note', () => {
    const sheet = (sections: ReturnType<typeof noteHeadings>) => (
      <NoteSheet
        head={null}
        rule="single"
        sections={sections}
        editor={
          <div>
            <div data-id="h1">
              <h2 className="bn-inline-content">References</h2>
            </div>
            <div data-id="h2">
              <h2 className="bn-inline-content">Delivery</h2>
            </div>
          </div>
        }
      />
    )
    const sections = noteHeadings([
      heading('h1', 'References'),
      heading('h2', 'Delivery'),
    ])
    mount(sheet(sections))
    const numbers = [...document.querySelectorAll('[data-section]')]
    expect(numbers.map(text)).toEqual(['1', '2'])
    expect(numbers[0]?.parentElement?.getAttribute('aria-hidden')).toBe('true')
    act(() => mounted?.render(sheet([])))
    expect(document.querySelector('[data-sheet-sections]')).toBeNull()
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

  /** The `···` on the page's kind, as the page holds it. */
  function Menu({ kind }: { kind: NoteKind }) {
    return (
      <NoteMoreMenu
        noteId="n1"
        title="Flent thesis"
        kind={useNoteKind('n1', kind)}
        saveNewVersion={saveNewVersion}
      />
    )
  }

  function mountMenu(kind: NoteKind = 'note') {
    mount(<Menu kind={kind} />)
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

  it('deletes through the confirm, leaving for the list first', async () => {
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
    ].find((b) => text(b) === 'Delete note')
    click(confirmButton)
    await settle()
    expect(nav.navigate).toHaveBeenCalledWith({
      to: '/notes',
      ignoreBlocker: true,
    })
    expect(fns.deleteNote).toHaveBeenCalledWith({ data: { id: 'n1' } })
    expect(toast).toHaveBeenCalledWith('Deleted Flent thesis')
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
    expect(text(win)).toContain('Delete this note?Flent thesis')
    expect(text(win)).toContain("Can't be undone")
    expect(text(win)).not.toContain('It leaves')
  })

  it('says what the note leaves: each record with its part', async () => {
    fns.previewNoteDeletion.mockResolvedValueOnce({
      title: 'Flent thesis',
      blockedReason: null,
      leaves: [
        { name: 'Flent', kind: 'company', role: 'filed' },
        { name: 'Karan Sodhi', kind: 'person', role: 'mentioned' },
      ],
    })
    const win = await deleteWindow()
    expect(text(win)).toContain(
      'Flent thesisIt leaves two recordsFlentFiled underKaran SodhiMentioned',
    )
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

const ACME = {
  target: { kind: 'record' as const, entityId: 'c9' },
  name: 'Acme',
  kind: 'company',
  object: null,
  parents: [],
}
const PAYMENTS_OPTION = {
  target: { kind: 'space' as const, entityId: 's2' },
  name: 'Payments',
  kind: 'space',
  object: null,
  parents: ['Fintech'],
}

const HEADINGS = [
  { id: 'h1', level: 2, text: 'References', number: 1 },
  { id: 'h2', level: 2, text: 'Delivery', number: 2 },
  { id: 'h3', level: 3, text: 'What would change our mind', number: 3 },
]

function Rail({
  note,
  headings = [],
}: {
  note: NoteData
  headings?: ReadonlyArray<(typeof HEADINGS)[number]>
}) {
  return (
    <NoteRail
      note={note}
      allSpaces={SPACES}
      headings={headings}
      onPreview={noop}
    />
  )
}

function rail(
  note: NoteData,
  headings: ReadonlyArray<(typeof HEADINGS)[number]> = [],
): HTMLElement {
  return dom(
    renderToStaticMarkup(
      <ClockProvider now={NOW}>
        <Rail note={note} headings={headings} />
      </ClockProvider>,
    ),
  )
}

/** A value as the rail draws it: `[Company] Flent`, its kind icon's name first. */
function value(el: Element): string {
  const kind = el.querySelector('[data-kind-icon]')?.getAttribute('aria-label')
  return kind === undefined || kind === null
    ? text(el)
    : `[${kind}] ${text(el)}`
}

/** A rail section's head and its values, in order. */
function group(host: ParentNode, name: string) {
  const el = host.querySelector(`[data-rail-section="${name}"]`)
  if (el === null) return null
  return {
    head: text(el.querySelector('h3')),
    values: [...el.querySelectorAll('[data-rail-value]')].map(value),
  }
}

/** The filed-under rows, as `name · KIND WORD`. */
function filings(host: ParentNode): Array<string> {
  return [...host.querySelectorAll('[data-filing]')].map(
    (row) =>
      `${text(row.querySelector(':scope > span:nth-child(2)'))} · ${text(row.querySelector('.uppercase'))}`,
  )
}

describe('the rail', () => {
  it('stands on the ground beside the sheet: caps heads, pinned under the bar and the gutter', () => {
    const host = rail(
      fixture({
        filedAgainst: [FLENT],
        mentions: [{ ...FLENT, noteKind: null }],
        backlinks: [IC_PREP],
      }),
      HEADINGS,
    )
    expect(
      [...host.querySelectorAll('[data-rail-section]')].map((el) =>
        el.getAttribute('data-rail-section'),
      ),
    ).toEqual([
      'filed-under',
      'outline',
      'mentions',
      'mentioned-in',
      'visibility',
    ])
    expect([...host.querySelectorAll('h3')].map(text)).toEqual([
      'Filed under · 1',
      'Outline',
      'Mentions 1',
      'Mentioned in 1',
      'Visible to',
    ])
    for (const head of host.querySelectorAll(
      '[data-rail-section]:not([data-rail-section="visibility"]) h3',
    ))
      expect(head.className.split(' ')).toEqual(
        expect.arrayContaining(['label-caps', 'text-graphite']),
      )
    const aside = host.querySelector('aside')?.className.split(' ')
    expect(aside).toEqual(
      expect.arrayContaining([
        'md:sticky',
        'md:top-15',
        'md:max-h-[calc(100dvh-4.5rem)]',
        'md:self-start',
        'md:overflow-y-auto',
      ]),
    )
    expect(aside?.some((c) => /^(bg|border)/.test(c))).toBe(false)
  })

  it('Filed under: one row per record or space as on a file, the kind at the right, ending + File under…', () => {
    const host = rail(
      fixture({
        filedAgainst: [FLENT, FUND],
        spaces: [{ id: 's2', name: 'Payments', archived: false }],
      }),
    )
    expect(
      text(host.querySelector('[data-rail-section="filed-under"] h3')),
    ).toBe('Filed under · 3')
    expect(filings(host)).toEqual([
      'Flent · Company',
      'Seed Fund II · Fund',
      'Fintech › Payments · Space',
    ])
    // A solid cell: ink for a record, pine for a space; the custom record
    // wears its object's glyph.
    const cell = (id: string) =>
      host.querySelector(`[data-filing="${id}"] > span`)?.className.split(' ')
    expect(cell('c1')).toContain('bg-hairline')
    expect(cell('s2')).toContain('bg-primary')
    expect(
      host.querySelector(
        '[data-filing="f1"] [data-kind-icon="custom"] [data-icon="finance"]',
      ),
    ).not.toBeNull()
    expect(host.querySelector('a[href="/companies/c1"]')).not.toBeNull()
    expect(host.querySelector('a[href="/o/funds/f1"]')).not.toBeNull()
    expect(host.querySelector('a[href="/spaces/s2"]')).not.toBeNull()
    // Each row has its own minus cell; the dashed row ends the block.
    expect(
      [...host.querySelectorAll('[data-filing] button')].map((b) =>
        b.getAttribute('aria-label'),
      ),
    ).toEqual([
      'Unfile from Flent',
      'Unfile from Seed Fund II',
      'Unfile from Payments',
    ])
    const add = host.querySelector('[data-file-under]')
    expect(text(add)).toBe('File under…')
    expect(add?.className.split(' ')).toContain('border-dashed')
  })

  it('Filed under keeps an archived space in the list', () => {
    const host = rail(
      fixture({
        spaces: [FINTECH, { id: 's9', name: 'Harbour', archived: true }],
      }),
    )
    expect(filings(host)).toEqual(['Fintech · Space', 'Harbour · Space'])
  })

  it('Filed under folds after five rows', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      ...FLENT,
      id: `c${String(i)}`,
      name: `Company ${String(i)}`,
    }))
    const host = rail(fixture({ filedAgainst: many }))
    expect(host.querySelectorAll('[data-filing]')).toHaveLength(5)
    expect(
      text(host.querySelector('[data-rail-section="filed-under"]')),
    ).toContain('2 more')
  })

  it('Filed under with nothing filed: the count 0 and + File under…', () => {
    const host = rail(fixture())
    expect(
      text(host.querySelector('[data-rail-section="filed-under"] h3')),
    ).toBe('Filed under · 0')
    expect(host.querySelectorAll('[data-filing]')).toHaveLength(0)
    expect(text(host.querySelector('[data-file-under]'))).toBe('File under…')
  })

  it('Outline: one row per heading, numbered, and none on a note with no headings', () => {
    expect(
      rail(fixture()).querySelector('[data-rail-section="outline"]'),
    ).toBeNull()
    const host = rail(fixture(), HEADINGS)
    expect(
      [...host.querySelectorAll('[data-outline-heading]')].map(text),
    ).toEqual(['1References', '2Delivery', '3What would change our mind'])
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
      head: 'Mentions 1',
      values: ['[Company] Flent'],
    })
    expect(group(linked, 'mentioned-in')).toEqual({
      head: 'Mentioned in 1',
      values: ['[Memo] IC prep'],
    })
    expect(
      linked.querySelector(
        '[data-rail-section="mentioned-in"] [data-note-kind="memo"]',
      ),
    ).not.toBeNull()
    expect(linked.querySelector('a[href="/notes/n9"]')).not.toBeNull()
  })

  it('Visible to: one row, Workspace or Only you, the switch beside the word for the author alone', () => {
    const mine = rail(fixture())
    expect(group(mine, 'visibility')).toEqual({
      head: 'Visible to',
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

  it('holds no Written or Edited rows: the letterhead’s byline says them', () => {
    const host = rail(fixture({ updatedAt: oct(15, 10, 0) }))
    expect(group(host, 'history')).toBeNull()
    expect(text(host)).not.toMatch(/Written|Edited/)
  })
})

describe('the rail’s controls', () => {
  function mountRail(
    note: NoteData,
    headings: ReadonlyArray<(typeof HEADINGS)[number]> = [],
  ) {
    mount(<Rail note={note} headings={headings} />)
  }

  /** The last toast's action, as sonner would draw its button. */
  function lastToast(): { message: unknown; undo: () => void } {
    const call = toast.mock.calls.at(-1)
    if (call === undefined) throw new Error('no toast')
    const [message, options] = call
    const onClick: unknown = Reflect.get(
      Reflect.get(options ?? {}, 'action') ?? {},
      'onClick',
    )
    if (typeof onClick !== 'function') throw new Error('no toast action')
    return { message, undo: () => void Reflect.apply(onClick, null, []) }
  }

  beforeEach(() => toast.mockClear())

  it('unfiles a record from its minus cell, and Undo files it again', async () => {
    mountRail(fixture({ filedAgainst: [FLENT] }))
    click(document.querySelector('[aria-label="Unfile from Flent"]'))
    await settle()
    expect(fns.unfileNoteFrom).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c1' },
    })
    expect(nav.invalidate).toHaveBeenCalled()
    const shown = lastToast()
    expect(shown.message).toBe('Unfiled from Flent')
    shown.undo()
    await settle()
    expect(fns.fileNoteAgainst).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c1' },
    })
  })

  it('unfiles a space through untagFromSpace, and Undo tags it again', async () => {
    mountRail(fixture({ spaces: [FINTECH] }))
    click(document.querySelector('[aria-label="Unfile from Fintech"]'))
    await settle()
    expect(fns.untagFromSpace).toHaveBeenCalledWith({
      data: { entityId: 'n1', spaceId: 's1' },
    })
    lastToast().undo()
    await settle()
    expect(fns.tagIntoSpace).toHaveBeenCalledWith({
      data: { entityId: 'n1', spaceId: 's1' },
    })
  })

  it('opens the File under popover from + File under…, offering Named in the note', async () => {
    mountRail(fixture({ spaces: [FINTECH] }))
    fns.getNoteFileUnderOptions.mockResolvedValueOnce({
      filed: ['s1'],
      bands: [
        { label: 'Named in the note', options: [ACME] },
        { label: 'Recent', options: [PAYMENTS_OPTION] },
      ],
    })
    click(document.querySelector('[data-file-under]'))
    await settle()
    expect(fns.getNoteFileUnderOptions).toHaveBeenCalledWith({
      data: { noteId: 'n1', q: '' },
    })
    expect(
      [
        ...document.querySelectorAll('[data-file-under-panel] [role="group"]'),
      ].map((g) => g.getAttribute('aria-label')),
    ).toEqual(['Named in the note', 'Recent'])
    click(document.querySelector('[data-file-under-option="c9"]'))
    await settle()
    expect(fns.fileNoteAgainst).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c9' },
    })
    click(document.querySelector('[data-file-under-option="s2"]'))
    await settle()
    expect(fns.tagIntoSpace).toHaveBeenCalledWith({
      data: { entityId: 'n1', spaceId: 's2' },
    })
  })

  it('an unfiled note that names a record offers File under <record> ↵ and Other…', async () => {
    fns.getNoteFileUnderOptions.mockResolvedValueOnce({
      filed: [],
      bands: [{ label: 'Named in the note', options: [ACME] }],
    })
    mountRail(
      fixture({
        mentions: [{ ...FLENT, id: 'c9', name: 'Acme', noteKind: null }],
      }),
    )
    await settle()
    const offer = document.querySelector('[data-note-offer]')
    expect(text(offer)).toBe('File under Acme↵Other…')
    // The offer stands in the dashed row's place.
    expect(
      [...document.querySelectorAll('[data-file-under]')].map(text),
    ).toEqual(['Other…'])
    click(document.querySelector('[data-file-guess="c9"]'))
    await settle()
    expect(fns.fileNoteAgainst).toHaveBeenCalledWith({
      data: { id: 'n1', targetId: 'c9' },
    })
    expect(lastToast().message).toBe('Filed under Acme')
  })

  it('an unfiled note that names nothing keeps + File under…', async () => {
    fns.getNoteFileUnderOptions.mockResolvedValueOnce({
      filed: [],
      bands: [{ label: 'Recent', options: [ACME] }],
    })
    mountRail(fixture())
    await settle()
    expect(document.querySelector('[data-note-offer]')).toBeNull()
    expect(text(document.querySelector('[data-file-under]'))).toBe(
      'File under…',
    )
  })

  it('Outline: the heading in view in medium weight, and a row scrolls the page to its heading', async () => {
    // The sheet's text and the bar, measured where the page has them.
    const pinned = document.createElement('header')
    pinned.setAttribute('data-note-bar', '')
    pinned.getBoundingClientRect = () => new DOMRect(0, 0, 800, 48)
    const sheet = document.createElement('div')
    sheet.setAttribute('data-sheet-text', '')
    const tops: Record<string, number> = { h1: -300, h2: 60, h3: 640 }
    for (const h of HEADINGS) {
      const block = document.createElement('div')
      block.setAttribute('data-id', h.id)
      block.getBoundingClientRect = () => new DOMRect(0, tops[h.id], 600, 24)
      sheet.append(block)
    }
    document.body.append(pinned, sheet)
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})

    mountRail(fixture(), HEADINGS)
    const row = (id: string) =>
      document.querySelector(`[data-outline-heading="${id}"]`)
    const strong = (id: string) =>
      row(id)?.querySelector('span:last-child')?.className.split(' ') ?? []
    // The last heading past the reading line under the bar is the one read.
    expect(row('h2')?.getAttribute('aria-current')).toBe('location')
    expect(strong('h2')).toContain('font-medium')
    expect(strong('h1')).not.toContain('font-medium')

    click(row('h3'))
    expect(scrollBy).toHaveBeenCalledWith(
      expect.objectContaining({ top: 640 - 48 - 24 }),
    )

    // The page scrolled: the third heading reaches the line.
    tops.h3 = 50
    act(() => {
      document.dispatchEvent(new Event('scroll'))
    })
    await settle(50)
    expect(row('h3')?.getAttribute('aria-current')).toBe('location')
    scrollBy.mockRestore()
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
