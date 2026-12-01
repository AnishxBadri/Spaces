import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import * as icons from './icons'
import { KindIcon } from './kind-icon'
import { LedgerRow, LedgerSection } from './ledger-section'
import { NewButton, SplitNewButton } from './new-button'
import { NoteKindIcon } from './note-kind-icon'
import {
  Card,
  FolderGround,
  ListPage,
  PAGE_EDGE,
  PageBody,
  PageHeader,
} from './page-header'
import { ProviderMark, brandOf } from './provider-mark'
import {
  SETTINGS_HEAD_CAP,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
} from './settings/settings-section'
import { ReadoutStrip, RecordBody, RecordHeader } from './record/record-parts'
import { Tabs } from './ui/tabs'

/**
 * The edges: a page meets its frame on one 24px line. The title sits on it,
 * and a card's content lands on it from the 12px gutter through the card's
 * 1px rule and 11px inset. The ground under the head is bone, every sheet on
 * it paper, and the page's tabbed object is its one ink folder. jsdom
 * measures nothing, so the geometry is proved by the classes and custom
 * properties that decide it.
 */

const src = fileURLToPath(new URL('..', import.meta.url))
const css = readFileSync(join(src, 'styles.css'), 'utf8')
const read = (path: string) => readFileSync(join(src, path), 'utf8')

/** Tailwind's spacing step: `px-3` is 3 × 4px. */
const STEP_PX = 4

/** Every class on the first element carrying `marker`. */
function classesOf(html: string, marker: string): Array<string> {
  const match = new RegExp(`class="([^"]*\\b${marker}[^"]*)"`).exec(html)
  expect(match, marker).not.toBeNull()
  return (match?.[1] ?? '').split(/\s+/)
}

/** Every class on the first element whose tag carries `attr`. */
function classesAt(html: string, attr: string): Array<string> {
  const tag = new RegExp(`<[a-z]+\\b[^>]*${attr}[^>]*>`).exec(html)?.[0]
  expect(tag, attr).toBeDefined()
  return (/class="([^"]*)"/.exec(tag ?? '')?.[1] ?? '').split(/\s+/)
}

/** The px a padding class like `px-3` / `pr-2` / `p-3` stands for. */
function padPx(
  classes: ReadonlyArray<string>,
  side: 'p' | 'px' | 'pr' | 'pt',
): number {
  const hit = classes.find((c) => new RegExp(`^${side}-[\\d.]+$`).test(c))
  return hit === undefined ? 0 : Number(hit.split('-')[1]) * STEP_PX
}

/** A custom property's rem value as px, from the rule it is declared in. */
function remPx(block: string, prop: string): number {
  const m = new RegExp(`${prop}:\\s*([\\d.]+)rem`).exec(block)
  if (m === null) throw new Error(`no ${prop}`)
  return Number(m[1]) * 16
}

function sourceFiles(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) ? [path] : []
  })
}

const cardBlock = /@utility card \{[\s\S]*?\n\}/.exec(css)?.[0] ?? ''
const folderBlock = /@utility folder \{[\s\S]*?\n\}/.exec(css)?.[0] ?? ''
const rootBlock = /:root \{[\s\S]*?\n\}/.exec(css)?.[0] ?? ''

/** The gutter, the 1px edge and the 11px inset: where a sheet's text lands. */
const GUTTER_PX = 12
const SHEET_EDGE = GUTTER_PX + 1 + remPx(cardBlock, '--inset')

const folderTabs = (trail?: ReactNode) => (
  <Tabs
    label="Views"
    items={[
      { id: 'all', label: 'All', count: 3 },
      { id: 'mine', label: 'Mine', count: 1 },
    ]}
    value="all"
    onValueChange={() => {}}
    {...(trail === undefined ? {} : { trail })}
  />
)

describe('E1 · the 24px edge', () => {
  it('puts the page title and the record name on it', () => {
    const head = classesOf(
      renderToStaticMarkup(<PageHeader title="Companies" />),
      'min-h-26',
    )
    expect(PAGE_EDGE).toBe('px-6')
    expect(padPx(head, 'px')).toBe(24)
    const record = classesOf(
      renderToStaticMarkup(
        <RecordHeader stamp={{ kind: 'Company' }} name="Flent" />,
      ),
      'h-12',
    )
    expect(padPx(record, 'px')).toBe(24)
  })

  it('lands a card’s content on it: 12px gutter + 1px rule + 11px inset', () => {
    const html = renderToStaticMarkup(
      <PageBody>
        <Card>
          <LedgerSection label="Due" count="2">
            <LedgerRow>Chase the data room</LedgerRow>
          </LedgerSection>
        </Card>
        <Card>
          <LedgerSection label="Later">
            <LedgerRow>Re-mark</LedgerRow>
          </LedgerSection>
        </Card>
      </PageBody>,
    )
    const body = classesAt(html, 'data-page-body')
    expect(body).toEqual(expect.arrayContaining(['p-3', 'gap-3']))
    expect(padPx(body, 'p')).toBe(GUTTER_PX)
    // Two cards, 12px apart, each a `card` box.
    expect(html.match(/data-card="true"/g)).toHaveLength(2)
    expect(html.match(/class="[^"]*\bcard\b[^"]*"/g)).toHaveLength(2)
    // The head band and the row both inset by the card's `--inset`.
    expect(classesAt(html, 'data-section-head')).toContain('px-(--inset)')
    expect(classesOf(html, 'h-ledger-row')).toContain('px-(--inset)')
    expect(cardBlock).toMatch(/border: 1px solid var\(--rule\)/)
    expect(SHEET_EDGE).toBe(24)
    // Outside a card a row keeps the page's own 24px.
    expect(remPx(rootBlock, '--inset')).toBe(24)
    // A folder's body insets its rows the same 11px.
    expect(remPx(folderBlock, '--inset')).toBe(remPx(cardBlock, '--inset'))
  })

  it('puts a folder’s first tab label on the line from the gutter, its toolbar 24px from the right', () => {
    const html = renderToStaticMarkup(
      <FolderGround>{folderTabs(<span data-search />)}</FolderGround>,
    )
    const ground = classesOf(html, 'pt-3')
    const tab = classesOf(html, 'tab-open')
    // The ground's 12px gutter, then the tab's 12px: the label on 24.
    expect(padPx(ground, 'px') + padPx(tab, 'px')).toBe(24)
    const trail = classesOf(html, 'h-9 min-w-0')
    expect(padPx(ground, 'px') + padPx(trail, 'pr')).toBe(24)
  })

  it('sets every surface’s first text on the line: Today, a list, a record, Notes, Portfolio', () => {
    // Today: the day strip, the notices and the rail cards are rule cards
    // whose rows take the card's inset.
    for (const [file, marker] of [
      ['components/today/day-strip.tsx', 'data-day-strip'],
      ['components/today/notices.tsx', 'aria-label="Notices"'],
      ['components/today/rail.tsx', 'aria-label="Portfolio"'],
      ['components/today/rail.tsx', `aria-label="What's moving"`],
    ] as const) {
      const at = read(file).indexOf(marker)
      expect(at, `${file} ${marker}`).toBeGreaterThan(-1)
      expect(read(file).slice(at, at + 240), marker).toMatch(/\bcard\b/)
    }
    // The strip is a card of a head over the hours, each taking the inset.
    expect(read('components/today/day-strip.tsx')).toMatch(
      /flex shrink-0 flex-col card/,
    )
    expect(read('components/today/day-strip.tsx')).toMatch(
      /h-16 px-\(--inset\)/,
    )
    expect(read('components/today/rail.tsx')).toMatch(
      /h-7 shrink-0 items-center border-b border-rule px-\(--inset\) label-caps/,
    )
    // Today sits in one PageBody: 12px gutter, cards 12px apart.
    expect(read('routes/_app/today.tsx')).toContain('<PageBody>')
    // A list's table hangs from its bar inside the PageBody gutter.
    // `min-h-0`: in the fixed pane the body may shrink to what is left.
    for (const list of ['companies', 'people', 'deals', 'files', 'notes'])
      expect(read(`routes/_app/${list}.tsx`), list).toMatch(
        /<PageBody className=(?:"min-h-0 pt-0"|\{cn\('pt-0', asTable && 'min-h-0'\)\})>/,
      )
    // Portfolio's figures are a boxed strip, its cells on the card inset.
    expect(read('components/portfolio-headline.tsx')).toContain(
      '<ReadoutStrip boxed',
    )
    const strip = renderToStaticMarkup(
      <ReadoutStrip boxed readouts={[{ label: 'Value', value: '$1M' }]} />,
    )
    expect(classesOf(strip, 'min-w-28')).toContain('px-(--inset)')
    // Notes: while it loads or fails, one card; once read, the folder's body.
    expect(read('routes/_app/notes.tsx')).toMatch(/<Card label="Notes"/)
    expect(read('components/notes/notes-ledger.tsx')).toMatch(/<FolderBody\b/)
  })
})

describe('E2 · one ink line under the head, the ··· on the content’s right edge', () => {
  it('closes the head on one 1px ink line, never the double', () => {
    const html = renderToStaticMarkup(<PageHeader title="Notes" />)
    const head = classesOf(html, 'min-h-26')
    expect(head).toEqual(
      expect.arrayContaining(['border-b', 'border-hairline']),
    )
    expect(html).not.toContain('double-rule')
  })

  it('draws the same ink line under the 48px bars: the phone top bar and the Ask heads', () => {
    const bar = /flex h-12 [^'"]*\bborder-b border-(\w+)/g
    const lines = (file: string) =>
      [...read(file).matchAll(bar)].map((m) => m[1])
    expect(lines('routes/_app.tsx')).toEqual(['hairline'])
    // The Threads list head and the thread head stand side by side.
    expect(lines('routes/_app/ask.tsx')).toEqual(['hairline', 'hairline'])
    expect(lines('components/ask/ask-dock.tsx')).toEqual(['hairline'])
  })

  it('sets the title at the page step below md and 28 on 32 from md up', () => {
    const at = css.indexOf('@utility title-serif {')
    const title = css.slice(at, css.indexOf('\n}', at))
    // Mobile first: the base is the page step, and `md` lifts it, so the
    // folded bar's `text-title` and every other step stay untouched.
    expect(title).toMatch(
      /font-size: var\(--text-page\);\s*line-height: var\(--text-page--line-height\);/,
    )
    expect(title).toMatch(
      /@variant md \{\s*font-size: 1\.75rem;\s*line-height: 2rem;\s*\}/,
    )
  })

  it('ends the head’s actions 24px in, where a folder bar’s last control ends', () => {
    // Proved by structure: the actions are the head's last flex child and
    // the head pads 24px; the ground pads 12px and the bar's tools 12px more.
    const html = renderToStaticMarkup(
      <PageHeader
        title="Companies"
        action={<button type="button">···</button>}
      />,
    )
    const head = classesOf(html, 'min-h-26')
    expect(head).toEqual(expect.arrayContaining(['flex', 'justify-between']))
    expect(html).toMatch(
      /data-head-actions-slot[^>]*>[\s\S]*<\/div><\/div><\/header>/,
    )
    expect(padPx(head, 'px')).toBe(GUTTER_PX + 12)
  })

  it('is spelled by no page under routes or components', () => {
    const hits = sourceFiles(src)
      .filter((f) => /\bdouble-rule\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f))
    expect(hits).toEqual([])
  })
})

describe('E9 · the ground is bone, the sheets are paper', () => {
  it('lays the bone ground under every app page, settings included, and the head on paper', () => {
    const app = read('routes/_app.tsx')
    expect(app).toContain('data-ground="bone"')
    expect(app).not.toMatch(/onSettings \? 'bg-paper'/)
    // The page fills the view, so the ground runs to its foot.
    expect(app).toMatch(/'flex min-w-0 flex-1 flex-col bg-bone pt-12 \*:flex-1/)
    expect(
      classesOf(renderToStaticMarkup(<PageHeader title="Deals" />), 'min-h-26'),
    ).toContain('bg-paper')
    expect(
      classesOf(
        renderToStaticMarkup(
          <RecordHeader stamp={{ kind: 'Company' }} name="Flent" />,
        ),
        'h-12',
      ),
    ).toContain('bg-paper')
    const body = classesAt(
      renderToStaticMarkup(<PageBody>x</PageBody>),
      'data-page-body',
    )
    expect(body).toEqual(expect.arrayContaining(['bg-bone', 'flex-1']))
  })

  it('makes every card paper, and a head that opens one its own paper head', () => {
    expect(cardBlock).toMatch(/background: var\(--paper\)/)
    // The section head that opens a card loses its bone and its top line.
    expect(cardBlock).toMatch(
      /\[data-section-head\]:first-child \{\s*border-top-width: 0;\s*background: var\(--paper\);/,
    )
    // In a folder a section head stays a bone band.
    expect(folderBlock).not.toMatch(
      /background: var\(--paper\);\s*\}\s*\n\s*& > ol/,
    )
  })

  it('carries bone on a bar pinned under the folded head, so nothing scrolls through the gutter', () => {
    const ground = classesOf(
      renderToStaticMarkup(<FolderGround pinned>x</FolderGround>),
      'pt-3',
    )
    expect(ground).toEqual(
      expect.arrayContaining(['bg-bone', 'sticky', 'md:top-12']),
    )
    const pinned = renderToStaticMarkup(
      <Tabs
        label="Record"
        pinned
        items={[{ id: 'a', label: 'A' }]}
        value="a"
        onValueChange={() => {}}
      />,
    )
    expect(classesAt(pinned, 'data-tab-scroll')).toContain('bg-bone')
  })

  it('turns Today’s rail into two paper cards: no bone rail, no ink edge', () => {
    const today = read('routes/_app/today.tsx')
    expect(today).toContain(
      '<aside className="flex w-full shrink-0 flex-col gap-3 xl:w-90">',
    )
    expect(today).not.toMatch(/bg-bone p-5/)
    expect(read('components/today/notices.tsx')).toContain(
      '<section aria-label="Notices" className="card">',
    )
  })
})

describe('E10 · one ink object on a page: the folder', () => {
  it('draws the bar on the ground with a hairline foot and the open tab joining the body', () => {
    const html = renderToStaticMarkup(
      <Tabs
        label="Record"
        items={[
          { id: 'a', label: 'Overview', uncounted: true },
          { id: 'b', label: 'Notes', count: 2 },
        ]}
        value="a"
        onValueChange={() => {}}
      >
        <p>Body</p>
      </Tabs>,
    )
    const bar = classesAt(html, 'role="tablist"')
    expect(bar).toEqual(
      expect.arrayContaining(['h-11', 'items-end', 'before:bg-hairline']),
    )
    expect(bar.some((c) => c.startsWith('bg-'))).toBe(false)
    // The open tab stands on the foot line: its foot is the line's row.
    expect(classesOf(html, 'tab-open')).toContain('h-9')
    expect(classesOf(html, 'tab-open')).not.toContain('top-px')
    // The body is the folder: paper, hairline sides and foot, no top.
    expect(classesAt(html, 'role="tabpanel"')).toContain('folder')
    expect(folderBlock).toMatch(/border: 1px solid var\(--hairline\)/)
    expect(folderBlock).toMatch(/border-top-width: 0/)
    expect(folderBlock).toMatch(/background: var\(--paper\)/)
  })

  it('keeps an inner bar plain: a rule foot and a rule-edged open tab', () => {
    const html = renderToStaticMarkup(
      <Tabs
        label="Sheets"
        plain
        items={[{ id: 'a', label: 'Sheet1' }]}
        value="a"
        onValueChange={() => {}}
      />,
    )
    expect(html).toContain('before:bg-rule')
    expect(html).not.toContain('before:bg-hairline')
    expect(classesOf(html, 'tab-open')).toContain('tab-open-plain')
    expect(css).toMatch(
      /@utility tab-open-plain \{\s*--tab-edge: var\(--rule\);/,
    )
  })

  it('frames a list’s table as the folder and a tabless table as a rule card', () => {
    for (const list of ['companies', 'people', 'deals', 'o.$objectSlug'])
      expect(read(`routes/_app/${list}.tsx`), list).toMatch(
        /<RecordTable\s+joined[^>]*?\n\s+folder\n/,
      )
    // Files and Notes are ledgers, not tables: the body is the folder itself.
    for (const ledger of [
      'components/files/files-ledger.tsx',
      'components/notes/notes-ledger.tsx',
    ])
      expect(read(ledger), ledger).toMatch(
        /<FolderBody\b[\s\S]*<ListFoot\s+folder\n/,
      )
    expect(read('routes/_app/portfolio.tsx')).not.toMatch(/\bfolder\b/)
    const table = read('components/table/record-table.tsx')
    expect(table).toContain("folder ? 'border-hairline' : 'border-rule'")
  })

  it('makes every record list a fixed pane whose head never folds', () => {
    for (const list of [
      'companies',
      'people',
      'deals',
      'o.$objectSlug',
      'files',
      'notes',
      'portfolio',
      'tasks',
    ]) {
      const text = read(`routes/_app/${list}.tsx`)
      expect(text, list).toMatch(/<ListPage(?: fixed=\{asTable\})?>/)
      expect(text, list).toMatch(/<PageHeader\b[^/]*?\n\s+index\n/)
      // Nothing on a list pins under a folded head any more.
      expect(text, list).not.toMatch(/FolderGround pinned|pinUnder/)
    }
    const pane = classesAt(
      renderToStaticMarkup(<ListPage>x</ListPage>),
      'data-list-page',
    )
    expect(pane).toEqual(
      expect.arrayContaining([
        'flex',
        'flex-col',
        'md:min-h-0',
        'md:h-dvh',
        'md:max-h-dvh',
      ]),
    )
    // Below md the list scrolls with the window: no height of its own.
    expect(pane.filter((c) => !c.startsWith('md:') && /h-/.test(c))).toEqual([])
  })

  it('gives a tabbed page exactly one folder and a tabless page none', () => {
    // Pages whose tabs ride the head: one folder body under them.
    for (const [page, bodies] of [
      ['routes/_app/meetings.tsx', 1],
      ['components/notes/notes-ledger.tsx', 1],
      ['routes/_app/review.tsx', 1],
      ['routes/_app/tasks.tsx', 1],
    ] as const) {
      const n = read(page).match(/<FolderBody\b/g)?.length ?? 0
      expect(n, page).toBe(bodies)
    }
    // Review falls back to a card when it has no tabs.
    expect(read('routes/_app/review.tsx')).toContain('<Card label="Review"')
    // Pages with no tab bar draw no hairline sheet.
    for (const page of [
      'routes/_app/portfolio.tsx',
      'routes/_app/mandate.tsx',
      'components/spaces-index.tsx',
    ]) {
      const text = read(page)
      expect(text, page).not.toMatch(
        /FolderBody|\bfolder\b|border-hairline bg-paper/,
      )
    }
  })

  it('wears no hairline on a rule card: Review’s items, Spaces’ lane heads', () => {
    for (const file of [
      'routes/_app/review.tsx',
      'components/inbox/suggestion-card.tsx',
      'components/inbox/discovery-group.tsx',
      'components/inbox/column-run-group.tsx',
    ])
      expect(read(file), file).not.toMatch(/border border-hairline bg-paper/)
    expect(read('components/spaces-index.tsx')).not.toMatch(
      /data-lane-heads[\s\S]{0,80}border-hairline/,
    )
  })
})

describe('E11 · a record’s rail sits on the ground', () => {
  it('prints the rail on the bone with no box, on the 24px edge, and stands the folder to its right', () => {
    const html = renderToStaticMarkup(
      <RecordBody groups details={<p>Domains</p>}>
        <Tabs
          label="Flent"
          pinned
          items={[{ id: 'overview', label: 'Overview', uncounted: true }]}
          value="overview"
          onValueChange={() => {}}
        >
          <p>Overview</p>
        </Tabs>
      </RecordBody>,
    )
    const body = classesAt(html, 'data-record-body="details"')
    expect(body).toEqual(
      expect.arrayContaining(['bg-bone', 'p-3', 'gap-3', 'xl:flex-row']),
    )
    const rail = classesAt(html, 'data-record-rail')
    expect(rail).toContain('xl:w-80')
    expect(rail.some((c) => /^(bg-|border)/.test(c))).toBe(false)
    expect(padPx(body, 'p') + padPx(rail, 'px')).toBe(24)
    expect(html).toMatch(/role="tabpanel"[^>]*class="[^"]*\bfolder\b/)
  })
})

describe('the 32px gutter is gone', () => {
  it('appears in no route or page-level component', () => {
    const hits = sourceFiles(src)
      .filter((f) =>
        /(^|[\s'"`])px-8([\s'"`]|$)/m.test(readFileSync(f, 'utf8')),
      )
      .map((f) => relative(src, f))
    expect(hits).toEqual([])
  })
})

describe('E4 · settings: the shared head, then group cards 800px wide on the ground', () => {
  const settingsCard =
    /@utility settings-card \{[\s\S]*?\n\}/.exec(css)?.[0] ?? ''

  const page = renderToStaticMarkup(
    <SettingsSection
      title="Currency"
      action={<button type="button">Add rate</button>}
    >
      <SettingsGroup title="Rates" count="3">
        <SettingsRow label="Base">
          <button type="button">USD</button>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup label="Ungrouped">
        <SettingsRow label="Name" />
      </SettingsGroup>
    </SettingsSection>,
  )

  it('draws the shared PageHeader: title on the 24px edge, one ink line, no eyebrow', () => {
    const head = classesOf(page, 'min-h-26')
    expect(head).toEqual(
      expect.arrayContaining([
        'bg-paper',
        'border-b',
        'border-hairline',
        'px-6',
      ]),
    )
    expect(page).not.toMatch(/Settings · /)
    expect(page).toContain('<h1')
  })

  it('ends the head’s action where the 800px column ends its content', () => {
    // 12px gutter + 800px card − 1px rule − 11px inset = 800px from the left.
    expect(SETTINGS_HEAD_CAP).toBe('pr-[max(1.5rem,calc(100%-50rem))]')
    expect(classesOf(page, 'min-h-26')).toContain(SETTINGS_HEAD_CAP)
    expect(GUTTER_PX + 800 - 1 - remPx(cardBlock, '--inset')).toBe(800)
  })

  it('lays the cards on the bone ground in one 800px column from the gutter, 12px apart', () => {
    const body = classesAt(page, 'data-page-body')
    expect(body).toEqual(expect.arrayContaining(['bg-bone', 'p-3']))
    const column = classesAt(page, 'data-settings-body')
    expect(column).toEqual(
      expect.arrayContaining(['max-w-200', 'gap-3', 'w-full']),
    )
    expect(column.some((c) => /^p[xlr]?-/.test(c))).toBe(false)
  })

  it('makes every group a paper rule card with its label on paper, rows on the 11px inset', () => {
    expect(page.match(/class="[^"]*\bcard settings-card\b/g)).toHaveLength(2)
    const head = classesAt(page, 'data-settings-group')
    expect(head).toEqual(
      expect.arrayContaining([
        'h-7',
        'border-b',
        'border-rule',
        'px-(--inset)',
      ]),
    )
    expect(head.some((c) => c.startsWith('bg-'))).toBe(false)
    const row = classesAt(page, 'data-settings-row')
    expect(row).toEqual(
      expect.arrayContaining([
        'min-h-12',
        'border-b',
        'border-rule',
        'px-(--inset)',
      ]),
    )
    // The last row stands on the card's own bottom rule.
    expect(settingsCard).toMatch(
      /& > :last-child,[\s\S]*border-bottom-width: 0/,
    )
    // No card on a settings page is hairline: there is no folder.
    const body = page.slice(page.indexOf('data-settings-body'))
    expect(body.slice(0, body.indexOf('data-save-anchor'))).not.toMatch(
      /border-hairline|\bfolder\b/,
    )
  })

  it('keeps the Save bar on the 24px edge under the same cap', () => {
    // 24px edge + 776px of content: its last control ends where the cards' does.
    expect(read('components/settings/settings-form.tsx')).toMatch(
      /box-content flex h-12 max-w-194 items-center gap-3 px-6/,
    )
    expect(24 + 194 * STEP_PX).toBe(800)
  })

  it('keeps lists full width: no cap on a list route', () => {
    for (const list of ['companies', 'people', 'deals', 'files', 'portfolio']) {
      expect(read(`routes/_app/${list}.tsx`), list).not.toMatch(/max-w-200/)
    }
  })
})

describe('E6 · every create is + New x, in pine', () => {
  it('draws `+ New x` as the primary with the new glyph', () => {
    const html = renderToStaticMarkup(<NewButton noun="company" />)
    expect(html).toContain('data-variant="default"')
    expect(html).toMatch(/<svg[^>]*data-icon="add"/)
    expect(html).toMatch(/>New company<\/button>$/)
  })

  it('splits Notes and Spaces, `▾` holding the templates', () => {
    const html = renderToStaticMarkup(
      <SplitNewButton
        noun="note"
        onNew={() => {}}
        templates={(trigger) => <span data-picker>{trigger}</span>}
      />,
    )
    expect(html).toContain('data-split-new')
    expect(html).toMatch(
      /data-picker[^>]*><button[^>]*aria-label="New note from a template"/,
    )
    expect(read('routes/_app/notes.tsx')).toMatch(
      /<SplitNewButton\s+noun="note"/,
    )
    expect(read('components/spaces-index.tsx')).toMatch(
      /<SplitNewButton\s+noun="space"/,
    )
    // The Spaces composer row is gone: the head's split is the way in.
    expect(read('components/spaces-index.tsx')).not.toContain(
      'data-composer-row',
    )
  })

  it('is the default trigger of every create window', () => {
    for (const [file, noun] of [
      ['components/create-company-dialog.tsx', '"company"'],
      ['components/create-person-dialog.tsx', '"person"'],
      ['components/create-deal-dialog.tsx', '"deal"'],
      ['components/create-record-dialog.tsx', '{singular}'],
    ]) {
      expect(read(file), file).toContain(`<NewButton noun=${noun}`)
    }
  })

  it('reads Upload on Files and Record a check, filled, on Portfolio', () => {
    // The Files head's `Upload` is the left half of its split button.
    const files = read('routes/_app/files.tsx')
    expect(files).toContain('action={<UploadButton />}')
    expect(files).not.toContain('NewButton')
    expect(read('components/files/upload-menu.tsx')).toMatch(
      /<icon\.upload[^>]*\/>\s*Upload\s*<\/Button>/,
    )
    expect(read('routes/_app/portfolio.tsx')).toContain(
      'trigger={<Button>Record a check</Button>}',
    )
  })

  it('keeps Tasks’ head button, which opens the one task window', () => {
    const tasks = read('routes/_app/tasks.tsx')
    expect(tasks).toMatch(
      /<NewButton\s+noun="task"[^>]*onClick=\{\(\) => openNewTask\(\)\}/,
    )
  })
})

describe('E7 · one icon list, one brand mark', () => {
  it('is the only icon-library import in the app, and that library is Carbon', () => {
    const importers = sourceFiles(src)
      .filter((f) =>
        /from ['"]@carbon\/icons-react['"]/.test(readFileSync(f, 'utf8')),
      )
      .map((f) => relative(src, f))
    expect(importers).toEqual(['components/icons.ts'])
  })

  it('names each noun by its Carbon glyph, or a plain noun where that name is taken', () => {
    const plain: Record<string, string> = {
      Page: 'document',
      Meeting: 'event',
      Square: 'checkbox',
      Place: 'location',
    }
    // Each glyph's display name is its Carbon name in kebab case.
    const nouns = Object.entries(icons).flatMap(([name, v]) =>
      'displayName' in v && typeof v.displayName === 'string'
        ? [{ name, glyph: v.displayName }]
        : [],
    )
    expect(nouns.length).toBeGreaterThan(40)
    const pascal = (kebab: string) =>
      kebab
        .split(/-+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join('')
    const misnamed = nouns
      .filter(({ name, glyph }) =>
        name in plain ? plain[name] !== glyph : pascal(glyph) !== name,
      )
      .map(({ name, glyph }) => `${name} draws ${glyph}`)
    expect(misnamed).toEqual([])
  })

  it('draws a glyph at 16px unless a class says otherwise, filled, named by Carbon', () => {
    const html = renderToStaticMarkup(<icons.icon.new />)
    expect(html).toContain('width="16"')
    expect(html).toContain('height="16"')
    expect(html).toContain('viewBox="0 0 32 32"')
    expect(html).toContain('fill="currentColor"')
    expect(html).toContain('data-icon="add"')
    expect(html).toContain('aria-hidden="true"')
    const sized = renderToStaticMarkup(<icons.Page className="size-5" />)
    expect(sized).toContain('class="size-5"')
    expect(sized).toContain('data-icon="document"')
  })

  it('passes no stroke to an icon and draws none below 16px', () => {
    // Carbon glyphs are filled; a stroke prop is only ever our own drawing's.
    const stroked = sourceFiles(src)
      .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
      .filter((f) => /strokeWidth/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f))
    expect(stroked).toEqual([])
    // An element named from the list (or the verb map) carrying size-3 or
    // size-3.5 in its own tag.
    const offenders = sourceFiles(src)
      .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
      .filter((f) => {
        const text = readFileSync(f, 'utf8')
        const imported = /import \{([^}]*)\} from '#\/components\/icons'/.exec(
          text,
        )
        if (imported === null) return false
        const names = imported[1]
          .split(',')
          .map(
            (n) =>
              n
                .trim()
                .split(/\s+as\s+/)
                .at(-1) ?? '',
          )
          .filter((n) => /^[A-Za-z]\w*$/.test(n))
          .map((n) => (n === 'icon' ? 'icon\\.\\w+' : n))
        if (names.length === 0) return false
        const tag = new RegExp(
          `<(${names.join('|')})\\b[^<]*?\\bsize-3(\\.5)?\\b[^<]*?\\/>`,
        )
        return tag.test(text)
      })
      .map((f) => relative(src, f))
    expect(offenders).toEqual([])
  })

  it('draws the note kinds on the Carbon grid, filled', () => {
    for (const kind of ['note', 'memo'] as const) {
      const html = renderToStaticMarkup(<NoteKindIcon kind={kind} />)
      expect(html, kind).toContain('viewBox="0 0 32 32"')
      expect(html, kind).toContain('fill="currentColor"')
      expect(html, kind).not.toContain('stroke')
      expect(html, kind).toContain('class="size-4 shrink-0"')
    }
  })

  it('keeps one kind-icon map, in the icon list', () => {
    const definers = sourceFiles(src)
      .filter((f) => /\bconst KIND_ICONS\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f))
    expect(definers).toEqual(['components/icons.ts'])
    // One person wears the single figure; the People page keeps the group.
    expect(icons.KIND_ICONS.person).toBe(icons.User)
    expect(
      renderToStaticMarkup(<KindIcon of={{ kind: 'person' }} />),
    ).toContain('data-icon="user"')
    const note = renderToStaticMarkup(
      <KindIcon of={{ kind: 'note', noteKind: 'memo' }} />,
    )
    expect(note).toContain('data-note-kind="memo"')
    expect(note).toContain('aria-label="Memo"')
    expect(note).toContain('title="Memo"')
    expect(note).toContain('class="size-4 shrink-0"')
    const Note = icons.KIND_ICONS.note
    if (Note === undefined) throw new Error('no note glyph')
    expect(renderToStaticMarkup(<Note />)).toContain('data-note-kind="note"')
  })

  it('maps each verb to one glyph and does not hand a verb glyph out by name', () => {
    for (const verb of [
      'new',
      'import',
      'filter',
      'sort',
      'columns',
      'search',
      'open',
      'upload',
      'enrich',
      'archive',
      'more',
    ] as const)
      expect(icons.icon[verb], verb).toBeDefined()
    for (const name of [
      'Plus',
      'X',
      'Trash2',
      'Upload',
      'Archive',
      'Search',
      'ListFilter',
      'ArrowUpDown',
      'Columns3',
      'Ellipsis',
      'Sparkles',
      'Add',
      'Close',
      'TrashCan',
      'Filter',
      'ArrowsVertical',
      'ColumnInsert',
      'OverflowMenuHorizontal',
      'MagicWand',
    ])
      expect(name in icons, name).toBe(false)
  })

  it('draws a brand only through ProviderMark, in its own colours', () => {
    const html = renderToStaticMarkup(<ProviderMark brand="googleDrive" />)
    expect(html).not.toContain('currentColor')
    expect(html).toContain('fill="#0066DA"')
    expect(html).toContain('aria-label="Google Drive"')
    const granola = renderToStaticMarkup(<ProviderMark brand="granola" />)
    expect(granola).toContain('src="/brands/granola.png"')
    expect(granola).not.toContain('<text')
    expect(brandOf('Apollo.io')).toBe('apollo')
    expect(brandOf('google-drive')).toBe('googleDrive')
    expect(brandOf('Echo')).toBeNull()
    // No other file spells a brand's colours or draws an inline logo.
    const brandColour = /#(4285f4|34a853|fbbc04|ea4335|0061d5|0066da)/i
    const drawers = sourceFiles(src)
      .filter((f) => brandColour.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f))
    expect(drawers).toEqual(['components/provider-mark.tsx'])
    const svgs = sourceFiles(src)
      .filter((f) => readFileSync(f, 'utf8').includes('<svg'))
      .map((f) => relative(src, f))
      .sort()
    // Each of these draws data or our own concept, never a logo.
    expect(svgs).toEqual([
      'components/dither-noun.tsx',
      'components/dither.tsx',
      'components/files/file-glyph.tsx',
      'components/files/file-row.tsx',
      'components/files/files-drop.tsx',
      'components/ledger-section.tsx',
      'components/meetings/date-leaf.tsx',
      'components/meetings/reply-mark.tsx',
      'components/note-kind-icon.tsx',
      'components/notes/note-glyph.tsx',
      'components/notes/note-leaf.tsx',
      'components/provider-mark.tsx',
      'components/record/record-parts.tsx',
      'components/space-overview.tsx',
      'components/tasks/task-box.tsx',
      'components/tasks/task-ruler.tsx',
      'components/today/day-strip.tsx',
      'components/twinkle.tsx',
      'components/ui/ask-control.tsx',
      'components/ui/window-controls.tsx',
      'components/wordmark.tsx',
      'lib/email/sanitize.ts',
      'lib/members/workspace-logo-file.ts',
    ])
  })
})

describe('E8 · a date band carries no count', () => {
  it('bands the Notes list with no count', () => {
    // Each date band prints its label alone: `This week`, `October`.
    expect(read('components/notes/notes-ledger.tsx')).toMatch(
      /<Band\s+label=\{band\.label\}\s+className="[^"]*"\s*\/>/,
    )
  })
})
