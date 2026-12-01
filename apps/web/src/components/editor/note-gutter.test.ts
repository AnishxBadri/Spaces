import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import { NOTE_INSET } from './note-column'
import { cn } from '#/lib/utils'
import { declared } from '#/test/tailwind-css'

/**
 * The note editor's side menu (`+` and the drag handle) against the chassis.
 * BlockNote floats the menu left of the hovered block, so its left edge is
 * the block's left edge minus the menu's width. Two guards keep it off the
 * sidebar at every width the sidebar shows at (1440 and 1100 included):
 * - in a window and on the mandate, the editor's column starts at
 *   `NOTE_INSET` inside its own sheet, at least the menu's width, and the
 *   editor adds no inset of its own — so the menu stays inside the sheet;
 *   on a note's page the menu moves into the sheet's margin; every head
 *   keeps the page's 24px edge;
 * - below `md`, where no hover shows the menu, the inset is the 24px edge;
 * - the chassis is its own stacking context on the z-scale, so a layer from
 *   `main` cannot paint over it even if one does cross.
 */

vi.mock('#/lib/server-fns', () => ({ listPinnedViews: vi.fn() }))

const src = fileURLToPath(new URL('../..', import.meta.url))
const read = (path: string) => readFileSync(`${src}/${path}`, 'utf8')
const css = read('styles.css')
const shell = read('routes/_app.tsx')
const noteHead = read('components/notes/note-head.tsx')
const noteSheet = read('components/notes/note-sheet.tsx')
const mandatePage = read('routes/_app/mandate.tsx')

/** The side menu's width, as measured in the browser at 1440 and 1100. */
const SIDE_MENU_PX = 48
const REM_PX = 16

/** The body of the first top-level rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`)
  expect(start, `no ${selector} rule in styles.css`).toBeGreaterThan(-1)
  return css.slice(start, css.indexOf('\n}', start))
}

/** The source from `from` up to (not including) `to`, both required. */
function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from)
  expect(start, `no ${from}`).toBeGreaterThan(-1)
  const end = text.indexOf(to, start)
  expect(end, `no ${to} after ${from}`).toBeGreaterThan(start)
  return text.slice(start, end)
}

/** A left inset spelled in a class string: what would move one column's
 *  left edge off the others. */
const LEFT_INSET = /(?:^|[\s'"])-?(?:px|pl|ps|mx|ml|ms)-[\w[(]/

describe('the note inset', () => {
  it('is at least the side menu’s width', () => {
    const m = /--note-gutter:\s*([\d.]+)rem;/.exec(rule(':root'))
    expect(m, '--note-gutter in rem on :root').not.toBeNull()
    expect(Number(m?.[1]) * REM_PX).toBeGreaterThanOrEqual(SIDE_MENU_PX)
  })

  it('compiles to the gutter as the left padding', async () => {
    expect(await declared(NOTE_INSET, 'padding-left')).toEqual([
      'var(--note-gutter)',
    ])
  })

  it('drops to the 24px edge below md', () => {
    const narrow = css.indexOf('\n@media (width < 48rem) {\n  :root {')
    expect(narrow, 'a top-level :root under md').toBeGreaterThan(-1)
    const block = css.slice(narrow, css.indexOf('\n}', narrow))
    expect(block).toMatch(/--note-gutter:\s*1\.5rem;/)
  })

  it('survives a page column’s own px-3 under cn', () => {
    expect(cn('px-3 pt-7', NOTE_INSET).split(' ')).toContain(NOTE_INSET)
  })

  it('is the only inset: the editor and its wrapper add none', () => {
    expect(css).not.toMatch(/\n\.prose-note\s*\{/)
    expect(rule('.prose-note .bn-editor')).toContain('padding-inline: 0;')
    for (const page of [noteSheet, mandatePage]) {
      const wrapper = /className="(prose-note[^"]*)"/.exec(page)
      expect(wrapper).not.toBeNull()
      expect(wrapper?.[1]).not.toMatch(LEFT_INSET)
    }
  })
})

describe('a note page: the bar on the page edge, the side menu in the sheet’s margin', () => {
  it('on /notes/$id, the bar at 24px and the text 24px past the 64px margin', () => {
    // The bar is every 48px head: the page edge, no inset of its own.
    const bar = between(noteHead, 'export function NoteBar', '</header>')
    expect(bar).toContain('cn(BAR_HEAD, PAGE_EDGE)')
    expect(noteHead).not.toMatch(/NOTE_INSET|NOTE_EDGE/)
    // A line is the margin, then the text cell 24px past the rule.
    const line = between(noteSheet, 'export function SheetLine', '\n}\n')
    expect(line).toContain('hidden w-16 shrink-0 md:block')
    expect(line).toContain("'min-w-0 flex-1 pr-6 pl-6 md:pr-14'")
    const text = between(noteSheet, 'data-sheet-text', '{editor}')
    expect(text).toContain('pl-6')
    expect(text).toContain('prose-note')
    // The sheet clips nothing: BlockNote's floating sheets draw outside.
    expect(noteSheet).not.toMatch(/overflow-(hidden|clip)/)
  })

  it('moves the side menu left by the margin it would cross, onto the paper', () => {
    // 64px of margin and 24px of text inset leave the block 88px in; the
    // 48px menu moved 40px lands on the paper's inner edge, left of the rule.
    const shift =
      /\[data-sheet-text\] \.bn-side-menu \{\s*translate: -([\d.]+)rem 0;/.exec(
        css,
      )
    expect(shift, 'the side menu translate in styles.css').not.toBeNull()
    expect(64 + 24 - SIDE_MENU_PX - Number(shift?.[1]) * REM_PX).toBe(0)
  })

  it('on /mandate, the facts and the prose; the head keeps the page edge', () => {
    const head = between(
      mandatePage,
      '<PageHeader\n        title="Mandate"',
      '/>',
    )
    // The title sits at the 24px page edge like every other page's.
    expect(head).not.toContain('NOTE_INSET')
    expect(head).not.toContain('className={')
    const facts = between(mandatePage, 'function FactsGrid', '</div>')
    expect(facts).toContain(
      "'flex shrink-0 flex-col border-b border-rule pr-6'",
    )
    expect(facts).toContain('NOTE_INSET')
    const prose = between(
      mandatePage,
      "cn('pt-6 pr-6 pb-8', NOTE_INSET)",
      '</div>',
    )
    expect(prose).toContain('<MandateProse')
  })
})

describe('the chassis', () => {
  it('is its own stacking context on the z-scale', async () => {
    const { CHASSIS_LAYER } = await import('#/components/app-sidebar')
    expect(await declared(CHASSIS_LAYER, 'isolation')).toEqual(['isolate'])
    expect(await declared(CHASSIS_LAYER, 'z-index')).toEqual([
      'var(--z-sticky)',
    ])
  })

  it('is the layer the shell’s sidebar frame wears', () => {
    expect(between(shell, '<aside', '</aside>')).toContain('CHASSIS_LAYER')
  })

  it('is never overlapped by main’s content box: main pads by its width', () => {
    // Expanded and collapsed: the frame's width and main's left padding move
    // together, so a page starts at or right of the chassis edge.
    expect(shell).toContain("narrow ? 'w-12' : 'w-58'")
    expect(shell).toContain("narrow ? 'md:pl-12' : 'md:pl-58'")
  })
})
