import { Window } from 'happy-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { Tabs } from './tabs.tsx'
import type { TabItem } from './tabs.tsx'
import { declared } from '#/test/tailwind-css'

/**
 * The folder bar's states this file owns: the one 44px bar on the ground,
 * an empty tab in graphite with no count, a counted tab in ink, the open
 * tab on paper running into the folder's body, the bar pinned under the
 * folded bar on bone, and a switch that never fades the open tab's fill.
 */

type Id = 'notes' | 'files' | 'history'
const items: Array<TabItem<Id>> = [
  { id: 'notes', label: 'Notes', count: 3 },
  { id: 'files', label: 'Files', count: 0 },
  { id: 'history', label: 'History', count: 0 },
]

const win = new Window()
type Doc = typeof win.document

function render(value: Id, pinned = false): Doc {
  const doc = win.document
  doc.body.innerHTML = renderToStaticMarkup(
    <Tabs
      label="Record"
      pinned={pinned}
      items={items}
      value={value}
      onValueChange={() => {}}
    >
      <p>Body</p>
    </Tabs>,
  )
  return doc
}

function tab(doc: Doc, name: string) {
  const found = Array.from(doc.querySelectorAll('[role="tab"]'))
    .filter((t) => t.textContent.startsWith(name))
    .at(0)
  if (!found) throw new Error(`no tab ${name}`)
  return found
}

const classes = (el: { className: string } | null | undefined) =>
  (el?.className ?? '').split(/\s+/)

describe('the bar', () => {
  it('is one 44px bar on the ground with no fill, the tabs sitting on its hairline foot', () => {
    const list = render('notes').querySelector('[role="tablist"]')
    expect(classes(list)).toEqual(
      expect.arrayContaining([
        'h-11',
        'items-end',
        'before:inset-x-0',
        'before:bg-hairline',
      ]),
    )
    expect(classes(list).filter((c) => /^(bg-|p[xt]-)/.test(c))).toEqual([])
  })

  it('hands the open tab’s body the folder: paper, a hairline frame open at the top', () => {
    const panel = render('notes').querySelector('[role="tabpanel"]')
    expect(classes(panel)).toContain('folder')
  })

  it('labels every tab in sentence-case sans, never the caps tier', () => {
    const doc = render('notes')
    for (const t of Array.from(doc.querySelectorAll('[role="tab"]'))) {
      expect(classes(t)).toContain('text-ui')
      expect(classes(t)).not.toContain('label-caps')
      expect(classes(t)).not.toContain('uppercase')
    }
  })
})

describe('a counted tab', () => {
  it('prints its count in mono ink beside the label', () => {
    const notes = tab(render('history'), 'Notes')
    expect(notes.textContent).toBe('Notes3')
    const count = notes.querySelector('[data-tab-count]')
    expect(count?.textContent).toBe('3')
    expect(classes(count)).toEqual(
      expect.arrayContaining(['mono', 'text-micro', 'text-foreground']),
    )
  })

  it('sets the count on the label’s baseline, the pair centred in the tab', () => {
    const notes = tab(render('history'), 'Notes')
    expect(classes(notes)).toEqual(
      expect.arrayContaining(['items-center', 'gap-1.5']),
    )
    const pair = notes.querySelector('[data-tab-count]')?.parentElement
    expect(pair?.parentElement).toBe(notes)
    expect(classes(pair)).toEqual(
      expect.arrayContaining(['inline-flex', 'items-baseline', 'gap-1.5']),
    )
    expect(pair?.textContent).toBe('Notes3')
  })

  it('keeps the suffix outside the baseline pair, centred on its own', () => {
    const doc = win.document
    doc.body.innerHTML = renderToStaticMarkup(
      <Tabs
        label="Views"
        items={[
          { id: 'a', label: 'All', count: 4, suffix: <span data-dirty /> },
        ]}
        value="a"
        onValueChange={() => {}}
      />,
    )
    const all = tab(doc, 'All')
    const pair = all.querySelector('[data-tab-count]')?.parentElement
    expect(pair?.querySelector('[data-dirty]')).toBeNull()
    expect(all.lastElementChild.hasAttribute('data-dirty')).toBe(true)
    expect(all.lastElementChild.previousElementSibling).toBe(pair)
  })

  it('leaves a tab without a count as its bare label, no pair and no count span', () => {
    const files = tab(render('notes'), 'Files')
    expect(files.children).toHaveLength(0)
    expect(files.innerHTML).toBe('Files')
  })
})

describe('the open tab', () => {
  it('is paper with the ink edge, standing on the foot line', () => {
    const notes = tab(render('notes'), 'Notes')
    expect(notes.getAttribute('aria-selected')).toBe('true')
    expect(classes(notes)).toEqual(
      expect.arrayContaining(['tab-open', 'h-9', 'px-3']),
    )
    // A pixel low would put its ink sides one row into the body's paper.
    expect(classes(notes)).not.toContain('top-px')
    for (const t of Array.from(
      render('notes').querySelectorAll('[role="tab"][aria-selected="false"]'),
    )) {
      expect(classes(t)).toEqual(expect.arrayContaining(['h-9', 'px-3']))
    }
  })

  it('carries a `labelId` on its label alone, the count outside it', () => {
    const doc = win.document
    doc.body.innerHTML = renderToStaticMarkup(
      <Tabs
        label="Views"
        labelId="open-view"
        items={items}
        value="notes"
        onValueChange={() => {}}
      />,
    )
    const named = Array.from(doc.querySelectorAll('#open-view'))
    expect(named).toHaveLength(1)
    const label = named.at(0)
    if (!label) throw new Error('no label')
    expect(label.textContent).toBe('Notes')
    expect(tab(doc, 'Notes').contains(label)).toBe(true)
    // A closed tab keeps its bare label.
    expect(tab(doc, 'Files').innerHTML).toBe('Files')
  })
})

describe('an empty tab', () => {
  it('stays in the head with no count, graphite, still a tab to open', () => {
    const doc = render('notes')
    const files = tab(doc, 'Files')
    expect(files.textContent).toBe('Files')
    expect(files.querySelector('[data-tab-count]')).toBeNull()
    expect(files.hasAttribute('data-empty')).toBe(true)
    expect(classes(files)).toContain('text-graphite')
    expect(classes(files)).toContain('hover:text-foreground')
    expect(classes(files)).not.toContain('text-foreground')
    expect(files.hasAttribute('disabled')).toBe(false)
  })

  it('prints no count when the caller gives none either', () => {
    const doc = win.document
    doc.body.innerHTML = renderToStaticMarkup(
      <Tabs
        label="Views"
        items={[
          { id: 'a', label: 'All' },
          { id: 'b', label: 'Mine' },
        ]}
        value="a"
        onValueChange={() => {}}
      />,
    )
    expect(doc.querySelectorAll('[data-tab-count]')).toHaveLength(0)
    expect(tab(doc, 'Mine').textContent).toBe('Mine')
  })

  it('prints its 0 only when the caller says the 0 is news, then the suffix', () => {
    const doc = win.document
    doc.body.innerHTML = renderToStaticMarkup(
      <Tabs
        label="Views"
        items={[
          { id: 'a', label: 'All', count: 0 },
          {
            id: 'b',
            label: 'Seed',
            count: 0,
            showZero: true,
            suffix: <span data-dirty />,
          },
        ]}
        value="b"
        onValueChange={() => {}}
      />,
    )
    expect(tab(doc, 'All').querySelector('[data-tab-count]')).toBeNull()
    const seed = tab(doc, 'Seed')
    expect(seed.querySelector('[data-tab-count]')?.textContent).toBe('0')
    expect(seed.hasAttribute('data-empty')).toBe(false)
    // The suffix follows the count.
    expect(seed.lastElementChild.hasAttribute('data-dirty')).toBe(true)
  })

  it('never dims its text with opacity — graphite is the second colour', () => {
    const doc = render('notes')
    for (const t of Array.from(doc.querySelectorAll('[role="tab"]'))) {
      expect(
        classes(t).filter(
          (c) => /(^|:)opacity-/.test(c) && !c.startsWith('disabled:'),
        ),
      ).toEqual([])
    }
  })

  it('reads at full ink once it is the open tab', () => {
    const files = tab(render('files'), 'Files')
    expect(files.getAttribute('aria-selected')).toBe('true')
    expect(classes(files)).toContain('text-foreground')
    // Still nothing to count.
    expect(files.querySelector('[data-tab-count]')).toBeNull()
  })

  it('is only the tab whose count is 0; a closed tab with content is ink', () => {
    const doc = render('history')
    const notes = tab(doc, 'Notes')
    expect(notes.getAttribute('aria-selected')).toBe('false')
    expect(notes.hasAttribute('data-empty')).toBe(false)
    expect(classes(notes)).toContain('text-foreground')
    expect(classes(notes)).not.toContain('text-graphite')
    expect(classes(notes.querySelector('[data-tab-count]'))).toContain(
      'text-foreground',
    )
    expect(doc.querySelectorAll('[data-empty]')).toHaveLength(2)
  })
})

describe('a pinned head', () => {
  it('sticks directly under the 48px head, above the body', () => {
    const bar = render('notes', true).querySelector('[data-tab-scroll]')
    // The head scrolls away below `md`, so the bar sits under the top bar
    // there: 48px down at every width.
    expect(classes(bar)).toEqual(
      expect.arrayContaining(['sticky', 'top-12', 'z-sticky']),
    )
    expect(classes(bar)).not.toContain('top-24')
    // Opaque bone, so rows scrolling under it never show through.
    expect(classes(bar)).toContain('bg-bone')
  })

  it('scrolls with the page when not pinned', () => {
    const bar = render('notes').querySelector('[data-tab-scroll]')
    expect(classes(bar)).not.toContain('sticky')
  })
})

describe('a bar too narrow for its tabs', () => {
  it('scrolls its tabs inside itself, the line running under all of them', () => {
    const doc = render('notes')
    const bar = doc.querySelector('[data-tab-scroll]')
    const list = doc.querySelector('[role="tablist"]')
    expect(list?.parentElement).toBe(bar)
    expect(classes(bar)).toEqual(
      expect.arrayContaining(['overflow-x-auto', 'overflow-y-hidden']),
    )
    // The tablist is as wide as its tabs, at least the bar: its foot line
    // spans every tab however far the bar scrolls.
    expect(classes(list)).toEqual(
      expect.arrayContaining(['w-max', 'min-w-full', 'before:inset-x-0']),
    )
  })
})

describe('a trail', () => {
  const trailOf = (flush: boolean) => {
    win.document.body.innerHTML = renderToStaticMarkup(
      <Tabs
        label="Views"
        items={items}
        value="notes"
        onValueChange={() => {}}
        flush={flush}
        trail={<input aria-label="Search" />}
      />,
    )
    return win.document.querySelector('[data-tab-trail]')
  }

  it('ends 12px in from the folder’s edge by default', () => {
    expect(classes(trailOf(false))).toContain('pr-3')
  })

  it('ends on the edge itself when flush: a list’s search box on the card’s border', () => {
    expect(classes(trailOf(true))).not.toContain('pr-3')
  })
})

describe('a tab switch', () => {
  // The open tab is an ink fill under a paper pane; fading that fill leaves
  // both tabs half-inked for a frame. Only the text colour may move.
  it('transitions colour only, on the open tab and the closed ones', async () => {
    const doc = render('notes')
    for (const t of Array.from(doc.querySelectorAll('[role="tab"]'))) {
      expect(await declared(t.className, 'transition-property')).toEqual([
        'color',
      ])
      expect(await declared(t.className, 'transition')).toEqual([])
    }
  })

  it('switches the fill at once: the open tab still draws one', async () => {
    const open = tab(render('notes'), 'Notes')
    // The ink edge; the paper pane is its `::before`.
    expect(await declared(open.className, 'background')).toContain(
      'var(--tab-edge, var(--hairline))',
    )
    // The plain bar's open tab swaps the edge for the rule, nothing else.
    expect(await declared('tab-open-plain', '--tab-edge')).toContain(
      'var(--rule)',
    )
    // Within the compositor budget: nothing over 250ms.
    expect(await declared(open.className, 'transition-duration')).toContain(
      '150ms',
    )
  })
})
