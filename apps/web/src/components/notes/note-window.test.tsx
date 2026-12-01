import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClockProvider } from '#/components/clock'
import type { NoteData } from './note-head'
import { NoteWindow, windowSaveState } from './note-window'

/**
 * A note's window over a record: the head (the mark, then Ask, `···`,
 * `Open as a page` and the close), the sheet's rows in place of a rail, the
 * foot's save word, the editor's floating menus mounted inside the window,
 * a stale link's one line, the rule that the close, Esc, Open as a page and a
 * confirmed leave land the last edit before the window lets go, and what it
 * shares with the note page: a file chip's viewer and a dropped file. Radix
 * runs in happy-dom; the editor is a stub that hands back its props.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/companies/c1' })
  for (const key of [
    'window',
    'document',
    'navigator',
    'location',
    'getComputedStyle',
  ])
    Reflect.set(globalThis, key, Reflect.get(win, key))
  // Radix's focus scope, portal and dismissable layer reach for the DOM's
  // classes by name.
  for (const name of Object.getOwnPropertyNames(win))
    if (/^[A-Z]/.test(name) && !(name in globalThis))
      Reflect.set(globalThis, name, Reflect.get(win, name))
  for (const name of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent'])
    Reflect.set(globalThis, name, Reflect.get(win, name))
  Reflect.set(globalThis, 'requestAnimationFrame', (cb: () => void) =>
    setTimeout(cb, 0),
  )
  Reflect.set(globalThis, 'cancelAnimationFrame', (id: number) =>
    clearTimeout(id),
  )
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

const fns = vi.hoisted(() => ({
  getNote: vi.fn((_: { data: { id: string } }): Promise<NoteData | null> =>
    Promise.resolve(null),
  ),
  getNoteWriteUp: vi.fn(() => Promise.resolve(null)),
  listSpaces: vi.fn(() => Promise.resolve([])),
  listTermsForNote: vi.fn(() => Promise.resolve([])),
  saveNote: vi.fn((_: unknown) => Promise.resolve()),
  setNoteKind: vi.fn(() => Promise.resolve()),
  noteWindowClosed: vi.fn(() => Promise.resolve({ queued: false })),
}))

const upload = vi.hoisted(() => ({
  uploadDocument: vi.fn(
    (_: {
      file: File
      fileAgainst: Array<{ kind: 'space'; entityId: string }>
    }): Promise<{ id: string }> => Promise.resolve({ id: 'd9' }),
  ),
}))

/** What the note registered with the router's blocker. */
const blocker = vi.hoisted(
  (): {
    shouldBlockFn:
      | ((args: {
          current: { pathname: string }
          next: { pathname: string }
        }) => boolean | Promise<boolean>)
      | null
  } => ({ shouldBlockFn: null }),
)

/** The editor stub's last props: its change callback and portal root. */
const editor = vi.hoisted(
  (): {
    onChange: ((snap: unknown) => void) | null
    onFileDrop: ((file: File) => Promise<unknown>) | null
    portalRoot: HTMLElement | null
  } => ({ onChange: null, onFileDrop: null, portalRoot: null }),
)

vi.mock('#/lib/server-fns', () => fns)
vi.mock('#/lib/documents/upload', () => upload)
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    loading: vi.fn(() => 't1'),
    success: vi.fn(),
    message: vi.fn(),
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
  // A filing chip links to its record or space.
  Link: (props: { children?: ReactNode }) => <a>{props.children}</a>,
  useBlocker: (opts: { shouldBlockFn: typeof blocker.shouldBlockFn }) => {
    blocker.shouldBlockFn = opts.shouldBlockFn
  },
}))
vi.mock('#/components/editor/note-editor', () => ({
  NoteEditor: (props: {
    onChange: (snap: unknown) => void
    onFileDrop?: (file: File) => Promise<unknown>
    portalRoot?: HTMLElement
  }) => {
    editor.onChange = props.onChange
    editor.onFileDrop = props.onFileDrop ?? null
    editor.portalRoot = props.portalRoot ?? null
    return <div data-editor-stub />
  },
  deriveMarkdown: (md: string) => md,
  extractMentionIds: () => [],
}))

const NOW = new Date(2026, 9, 26, 12, 0).toISOString()
const oct = (day: number) => new Date(2026, 9, day, 14, 2).toISOString()

function note(over: Partial<NoteData> = {}): NoteData {
  return {
    id: 'n1',
    title: 'Founder call',
    bodyJson: null,
    kind: 'note',
    author: 'Sam Lee',
    createdAt: oct(11),
    updatedAt: oct(11),
    backlinks: [],
    mentions: [],
    spaces: [],
    filedAgainst: [],
    isPrivate: false,
    isMine: false,
    replacedBy: null,
    openIn: null,
    via: null,
    ...over,
  }
}

const data = (over: Partial<NoteData> = {}): NoteData => note(over)

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(async () => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
  editor.onChange = null
  editor.onFileDrop = null
  editor.portalRoot = null
  blocker.shouldBlockFn = null
  // An unmount with an edit pending still saves it; let that land first.
  await new Promise((resolve) => setTimeout(resolve, 10))
  fns.getNote.mockReset()
  fns.saveNote.mockReset()
  fns.saveNote.mockImplementation(() => Promise.resolve())
  upload.uploadDocument.mockClear()
  Reflect.deleteProperty(window, 'confirm')
})

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)))

async function open(found: NoteData | null) {
  fns.getNote.mockImplementation(() => Promise.resolve(found))
  const onClose = vi.fn()
  const onOpenPage = vi.fn()
  host = document.createElement('div')
  document.body.appendChild(host)
  const r = createRoot(host)
  root = r
  act(() =>
    r.render(
      <ClockProvider now={NOW}>
        <NoteWindow id="n1" onClose={onClose} onOpenPage={onOpenPage} />
      </ClockProvider>,
    ),
  )
  await flush()
  await flush()
  return { onClose, onOpenPage }
}

const sheet = () => document.querySelector('[data-note-window]')
const part = (name: string) =>
  document.querySelector(`[data-note-window-${name}]`)

const control = (selector: string): Element => {
  const found = document.querySelector(selector)
  if (found === null) throw new Error(`no ${selector}`)
  return found
}
const closeButton = () => control('[data-window-close]')
const openAsPage = () => control('[data-open-as-page]')

const click = async (el: Element) => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

/** An edit the editor reports, still inside the autosave's debounce. */
const type = () =>
  act(() => {
    editor.onChange?.({ document: [], blocksToMarkdownLossy: () => '' })
  })

describe('the head', () => {
  it('leads on the kind icon, then Ask, ···, Open as a page, a divider and the close', async () => {
    await open(data())
    const head = part('head')
    expect(
      head?.querySelector('[data-note-window-mark] [data-note-kind="note"]'),
    ).not.toBeNull()
    expect(
      head?.querySelector('[data-note-kind]')?.getAttribute('class'),
    ).toContain('size-5')
    // The title is the sheet's; the head holds no field.
    expect(head?.querySelector('input')).toBeNull()
    const order = [
      ...(head?.querySelectorAll(
        '[data-ask-button], button[aria-haspopup="menu"], [data-open-as-page], [data-window-close]',
      ) ?? []),
    ].map((b) =>
      b.hasAttribute('data-ask-button')
        ? 'ask'
        : b.hasAttribute('data-open-as-page')
          ? 'page'
          : b.hasAttribute('data-window-close')
            ? 'close'
            : 'more',
    )
    expect(order).toEqual(['ask', 'more', 'page', 'close'])
    // The kind is the mark, never a word in the head.
    expect(head?.textContent).not.toMatch(/\b(Note|Memo)\b/)
  })

  it('leads a recorder’s note on the recorder’s logo, in the same slot', async () => {
    await open(data({ via: { tool: 'Granola', author: 'Sam Lee' } }))
    const mark = part('mark')
    expect(
      mark
        ?.querySelector('[data-provider-mark]')
        ?.getAttribute('data-provider-mark'),
    ).toBe('granola')
    expect(mark?.querySelector('[data-note-kind]')).toBeNull()
  })

  it('puts the caret in the title of a note with none', async () => {
    await open(data({ title: '' }))
    const title = part('body')?.querySelector('[data-letterhead] input')
    expect(title?.getAttribute('placeholder')).toBe('Untitled')
    expect(document.activeElement).toBe(title)
  })
})

describe('the sheet', () => {
  it('holds Filed under, Written and Visible to under the title, with no rail and no shadow', async () => {
    await open(data({ isMine: true }))
    const body = part('body')
    expect(body?.querySelector('[data-letterhead] input')).toHaveProperty(
      'value',
      'Founder call',
    )
    expect(
      [...(body?.querySelectorAll('[data-sheet-row]') ?? [])].map((r) =>
        r.getAttribute('data-sheet-row'),
      ),
    ).toEqual(['filed-under', 'written', 'visible-to'])
    expect(
      body?.querySelector('[data-sheet-row="filed-under"] [data-file-under]'),
    ).not.toBeNull()
    // `Written` is the byline, so the letterhead carries none.
    expect(
      body?.querySelector('[data-letterhead] [data-note-byline]'),
    ).toBeNull()
    expect(
      body?.querySelector('[data-sheet-row="written"] [data-note-byline]')
        ?.textContent,
    ).toContain('Sam Lee')
    expect(
      body?.querySelector('[data-sheet-row="visible-to"] [role="switch"]'),
    ).not.toBeNull()
    expect(sheet()?.querySelector('[data-note-rail]')).toBeNull()
    expect(sheet()?.querySelector('[data-sheet-shadow]')).toBeNull()
    expect(
      body
        ?.querySelector('[data-sheet-close]')
        ?.getAttribute('data-sheet-close'),
    ).toBe('single')
  })
})

describe('the foot', () => {
  it('is the save word alone, Saved from the start', async () => {
    await open(data({ isPrivate: true, isMine: true }))
    const foot = part('foot')
    expect(foot?.textContent).toBe('Saved')
    expect(foot?.querySelector('button')).toBeNull()
    expect(windowSaveState('idle')).toBe('saved')
    expect(windowSaveState('failed')).toBe('failed')
  })
})

describe('the body', () => {
  it('mounts the editor’s floating menus inside the sheet, outside the scroller, under .prose-note', async () => {
    await open(data())
    const portal = editor.portalRoot
    if (portal === null) throw new Error('no portal root')
    expect(portal.getAttribute('data-note-window-portal')).not.toBeNull()
    expect(sheet()?.contains(portal)).toBe(true)
    expect(part('body')?.contains(portal)).toBe(false)
    expect(portal.className).toBe('prose-note')
    expect(
      part('body')?.querySelector('.prose-note [data-editor-stub]'),
    ).not.toBeNull()
  })
})

describe('closing', () => {
  it('lands the last edit before the close closes', async () => {
    const { onClose } = await open(data())
    type()
    await click(closeButton())
    expect(fns.saveNote).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(fns.saveNote.mock.invocationCallOrder[0]).toBeLessThan(
      onClose.mock.invocationCallOrder[0],
    )
  })

  it('lands the last edit before Esc closes', async () => {
    const { onClose } = await open(data())
    type()
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
    })
    await flush()
    expect(fns.saveNote).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('stays open on Not saved · Retry when that save fails', async () => {
    fns.saveNote.mockImplementation(() => Promise.reject(new Error('down')))
    const { onClose } = await open(data())
    type()
    await click(closeButton())
    expect(onClose).not.toHaveBeenCalled()
    expect(sheet()).not.toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Not saved · Retry',
    )
  })

  it('opens the page only once the edit has landed', async () => {
    const { onOpenPage } = await open(data())
    type()
    await click(openAsPage())
    expect(fns.saveNote).toHaveBeenCalledOnce()
    expect(onOpenPage).toHaveBeenCalledOnce()
  })

  it('still lands the last edit when Back takes the window away', async () => {
    const { onClose } = await open(data())
    type()
    act(() =>
      root?.render(
        <ClockProvider now={NOW}>
          <NoteWindow id={null} onClose={onClose} onOpenPage={() => {}} />
        </ClockProvider>,
      ),
    )
    await flush()
    expect(sheet()).toBeNull()
    expect(fns.saveNote).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes at once with nothing to save', async () => {
    const { onClose } = await open(data())
    await click(closeButton())
    expect(fns.saveNote).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })
})

/** The browser's leave confirm, answered. */
function answer(yes: boolean) {
  const confirm = vi.fn(() => yes)
  Reflect.set(window, 'confirm', confirm)
  return confirm
}

describe('leaving the record', () => {
  const away = {
    current: { pathname: '/companies/c1' },
    next: { pathname: '/today' },
  }

  it('lands an edit still inside the debounce once leaving is confirmed', async () => {
    const confirm = answer(true)
    await open(data())
    type()
    const shouldBlock = blocker.shouldBlockFn
    if (shouldBlock === null) throw new Error('no blocker')
    let blocked: boolean | null = null
    await act(async () => {
      blocked = await shouldBlock(away)
    })
    expect(confirm).toHaveBeenCalledOnce()
    // The save ran before the navigation was let through, not after.
    expect(fns.saveNote).toHaveBeenCalledOnce()
    expect(blocked).toBe(false)
  })

  it('stays, saving nothing yet, when leaving is refused', async () => {
    answer(false)
    await open(data())
    type()
    const shouldBlock = blocker.shouldBlockFn
    if (shouldBlock === null) throw new Error('no blocker')
    expect(await shouldBlock(away)).toBe(true)
    expect(fns.saveNote).not.toHaveBeenCalled()
  })

  it('never asks for a change on the same page, or with nothing to save', async () => {
    const confirm = answer(true)
    await open(data())
    const shouldBlock = blocker.shouldBlockFn
    if (shouldBlock === null) throw new Error('no blocker')
    expect(await shouldBlock(away)).toBe(false)
    type()
    expect(
      await shouldBlock({ current: away.current, next: away.current }),
    ).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
  })
})

describe('files', () => {
  it('files a dropped file where the note is filed and hands the editor its chip', async () => {
    await open(
      data({
        spaces: [
          { id: 's1', name: 'Fund II', archived: false },
          { id: 's2', name: 'Climate', archived: false },
        ],
      }),
    )
    const drop = editor.onFileDrop
    if (drop === null) throw new Error('the window took no drops')
    const file = new File(['%PDF'], 'Flent deck.pdf')
    let dropped: unknown = null
    await act(async () => {
      dropped = await drop(file)
    })
    expect(upload.uploadDocument).toHaveBeenCalledOnce()
    expect(upload.uploadDocument.mock.calls.at(0)?.[0]).toMatchObject({
      file,
      fileAgainst: [
        { kind: 'space', entityId: 's1' },
        { kind: 'space', entityId: 's2' },
      ],
    })
    expect(dropped).toEqual({ entityId: 'd9', label: 'Flent deck.pdf' })
  })
})

describe('a stale link', () => {
  it('says so in one line, with the close', async () => {
    const { onClose } = await open(null)
    expect(
      document.querySelector('[data-note-window-state="gone"]')?.textContent,
    ).toBe('It was deleted, or the link is wrong.')
    expect(part('foot')).toBeNull()
    await click(closeButton())
    expect(onClose).toHaveBeenCalledOnce()
  })
})
