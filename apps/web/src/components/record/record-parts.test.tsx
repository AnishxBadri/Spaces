import { Window } from 'happy-dom'
import type { ComponentProps, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import {
  openRecordTab,
  recordSearch,
  recordTabCounts,
} from '#/lib/records/record-tabs'
import {
  DetailsAddRow,
  PropertyCell,
  PropertyGrid,
  RailGroup,
  RailGroupRow,
  RailSection,
  RecordBody,
  RecordHeader,
  StageStepper,
} from './record-parts.tsx'
import { ListPage } from '../page-header.tsx'
import { RecordTabs } from './record-tabs.tsx'
import type { RelationSection } from './relation-section.tsx'

/**
 * A record's body: the 300px rail on bone left — the property grid as
 * label–value rows, then the relationship groups — and the tab head over
 * one view right: Overview first and uncounted, every other tab that holds
 * something counted and an empty one graphite with none.
 */

const win = new Window()

function render(node: ReactNode) {
  const doc = win.document
  doc.body.innerHTML = renderToStaticMarkup(node)
  return doc
}

const classes = (el: { className: string } | null) =>
  (el?.className ?? '').split(/\s+/)

const counts = { notes: 2, interactions: 1, files: 0, history: 7 }

function record(tab: 'overview' | 'notes' | 'files' = 'notes') {
  return render(
    <RecordBody
      groups
      details={
        <>
          <PropertyGrid>
            <PropertyCell label="Founded">2019</PropertyCell>
            <PropertyCell label="Business model">B2B</PropertyCell>
          </PropertyGrid>
          <RailGroup label="Team" count={1} add={(trigger) => trigger}>
            <RailGroupRow>Ishaan</RailGroupRow>
          </RailGroup>
        </>
      }
    >
      <RecordTabs
        label="Vayu Orbital"
        recordId="vayu"
        tab={tab}
        counts={counts}
        onTabChange={() => {}}
        panels={{
          overview: <p data-panel="overview">Overview</p>,
          notes: <p data-panel="notes">Notes</p>,
          interactions: <p data-panel="interactions">Interactions</p>,
          files: <p data-panel="files">Files</p>,
          history: <p data-panel="history">History</p>,
        }}
      />
    </RecordBody>,
  )
}

describe('the details slot', () => {
  it('is the one column beside the view: 320px on the ground on the left, with no box', () => {
    const doc = record()
    const body = doc.querySelector('[data-record-body="details"]')
    const asides = doc.querySelectorAll('aside')
    expect(asides).toHaveLength(1)
    const details = doc.querySelector('aside[aria-label="Details"]')
    expect(details).not.toBeNull()
    expect(classes(details)).toEqual(
      expect.arrayContaining(['xl:w-80', 'px-3', 'gap-3']),
    )
    expect(classes(details).filter((c) => /(^|:)(bg-|border)/.test(c))).toEqual(
      [],
    )
    expect(classes(body)).toEqual(
      expect.arrayContaining(['bg-bone', 'p-3', 'gap-3']),
    )
    // Details first, then the view taking the rest.
    expect(body?.firstElementChild).toBe(details)
    const view = details?.nextElementSibling ?? null
    expect(classes(view)).toEqual(expect.arrayContaining(['flex-1', 'min-w-0']))
    expect(view?.querySelector('[role="tablist"]')).not.toBeNull()
    expect(details?.querySelector('[role="tablist"]')).toBeNull()
  })

  it('prints the attribute rows on the ground: no box, a 104px sans graphite label lane, a rule under each', () => {
    const doc = record()
    const grid = doc.querySelector('[data-property-grid]')
    expect(classes(grid)).not.toContain('md:grid-cols-2')
    expect(classes(grid)).not.toContain('border')
    expect(classes(grid)).toEqual(
      expect.arrayContaining(['border-t', 'border-rule']),
    )
    const labels = Array.from(doc.querySelectorAll('[data-property-label]'))
    expect(labels.map((l) => l.textContent)).toEqual([
      'Founded',
      'Business model',
    ])
    for (const l of labels) {
      expect(classes(l)).toEqual(
        expect.arrayContaining(['w-26', 'py-2', 'text-label', 'text-graphite']),
      )
      expect(classes(l)).not.toContain('bg-bone')
      expect(classes(l)).not.toContain('border-r')
      expect(classes(l)).not.toContain('mono')
      expect(classes(l)).not.toContain('lowercase')
      expect(classes(l)).not.toContain('field-label')
      // A long name wraps, never truncates.
      expect(l.outerHTML).not.toContain('truncate')
      // The value follows in the same row, left-aligned, with no sheet of its own.
      const value = l.nextElementSibling
      expect(classes(value)).toEqual(expect.arrayContaining(['text-ui']))
      expect(classes(value)).not.toContain('bg-paper')
      expect(classes(value)).not.toContain('text-right')
      // Rows are separated by a rule.
      expect(classes(l.parentElement)).toEqual(
        expect.arrayContaining(['border-b', 'border-rule']),
      )
    }
  })
  it('draws an empty rail section as its one Name + row, no head and no sentence', () => {
    const doc = render(
      <RailSection label="Spaces" meta="0" empty>
        <DetailsAddRow>Add to a space…</DetailsAddRow>
      </RailSection>,
    )
    const section = doc.querySelector('section')
    expect(section?.getAttribute('aria-label')).toBe('Spaces')
    expect(section?.querySelector('h2')).toBeNull()
    const row = section?.querySelector('[data-empty-row]')
    expect(row?.textContent).toBe('Spaces+')
    expect(section?.textContent).toBe('Spaces+')
  })

  it('heads a relationship group in sans graphite with its + at the right, rows on rules', () => {
    const doc = record()
    const section = doc.querySelector('aside section[aria-label="Team"]')
    const head = section?.querySelector('h2') ?? null
    expect(head?.textContent).toBe('Team')
    expect(classes(head)).toEqual(
      expect.arrayContaining(['text-ui', 'text-graphite']),
    )
    const plus = section?.querySelector('button[aria-label="Add to Team"]')
    expect(plus?.textContent).toBe('+')
    const row = section?.querySelector('li') ?? null
    expect(row?.textContent).toBe('Ishaan')
    expect(classes(row)).toEqual(
      expect.arrayContaining(['border-b', 'border-rule', 'text-foreground']),
    )
  })

  it('draws an empty group as its one Name + row, and nothing with nothing to add', () => {
    const doc = render(
      <>
        <RailGroup label="Spaces" count={0} empty add={(trigger) => trigger} />
        <RailGroup label="Waiting" count={0} empty />
      </>,
    )
    const sections = doc.querySelectorAll('section')
    expect(sections).toHaveLength(1)
    expect(sections[0].textContent).toBe('Spaces+')
    expect(sections[0].querySelector('[data-empty-row]')).not.toBeNull()
    expect(doc.body.textContent).not.toMatch(/0/)
  })

  it('heads a group that swaps its one record with the swap glyph, named Change, never a +', () => {
    const doc = render(
      <RailGroup
        label="Company"
        count={1}
        change="Change company…"
        add={(trigger) => trigger}
      >
        <RailGroupRow>Flent</RailGroupRow>
      </RailGroup>,
    )
    const section = doc.querySelector('section[aria-label="Company"]')
    expect(section?.querySelector('button[aria-label="Add to Company"]')).toBe(
      null,
    )
    const change = section?.querySelector('[data-rail-change]')
    expect(change?.getAttribute('aria-label')).toBe('Change company…')
    expect(change?.textContent).toBe('')
    expect(change?.querySelector('svg')?.getAttribute('data-icon')).toBe(
      'repeat',
    )
    // The tooltip is armed on the same button the popover opens from.
    expect(change?.getAttribute('data-slot')).toBe('tooltip-trigger')
  })

  it('gives a group that swaps its one record no way to clear it', () => {
    // @ts-expect-error a required single relationship takes no unlink
    const props: ComponentProps<typeof RelationSection> = {
      label: 'Company',
      rows: [],
      change: 'Change company…',
      onRemove: () => {},
    }
    expect(props.change).toBe('Change company…')
  })

  it('hints the edit keys under the grid only while a cell has the caret', () => {
    const hint = record().querySelector('[data-edit-hint]')
    expect(hint?.textContent).toBe('↵ save   esc revert   ⇥ next cell')
    expect(classes(hint)).toEqual(
      expect.arrayContaining([
        'hidden',
        'group-has-[:is(input,textarea):focus]/grid:block',
      ]),
    )
  })
})

describe('the fixed pane at xl', () => {
  it('scrolls the rail in its own full-height column, never sticking under a bar', () => {
    const rail = classes(record().querySelector('[data-record-rail]'))
    expect(rail).toEqual(
      expect.arrayContaining(['xl:h-full', 'xl:overflow-y-auto', 'xl:w-80']),
    )
    expect(rail.filter((c) => /sticky|top-|max-h-|self-start/.test(c))).toEqual(
      [],
    )
  })

  it('lets the view and the folder take the height, and scrolls the folder body inside', () => {
    const doc = record()
    const body = classes(doc.querySelector('[data-record-body="details"]'))
    expect(body).toEqual(expect.arrayContaining(['min-h-0', 'flex-1']))
    const view = doc.querySelector('[data-record-view]')
    expect(classes(view)).toEqual(
      expect.arrayContaining(['flex-1', 'xl:min-h-0']),
    )
    const tabs = view?.firstElementChild ?? null
    expect(classes(tabs)).toEqual(
      expect.arrayContaining(['xl:min-h-0', 'xl:flex-1']),
    )
    const folder = doc.querySelector('[data-folder-scroll]')
    expect(folder?.getAttribute('role')).toBe('tabpanel')
    expect(classes(folder)).toEqual(
      expect.arrayContaining([
        'folder',
        'flex-1',
        'xl:min-h-0',
        'xl:overflow-y-auto',
        // Rows keep their height and the folder scrolls, not squeezes.
        'xl:*:shrink-0',
      ]),
    )
    // Nothing on the way down clips: a popover's anchor stays unclipped.
    for (const el of [view, tabs, folder])
      expect(
        classes(el).filter((c) => /overflow-(clip|hidden)/.test(c)),
      ).toEqual([])
  })

  it('caps the record shell at the view’s height from xl only', () => {
    const doc = render(<ListPage from="xl">x</ListPage>)
    const pane = classes(doc.querySelector('[data-pane-from="xl"]'))
    expect(pane).toEqual(
      expect.arrayContaining([
        'flex',
        'flex-col',
        'xl:h-dvh',
        'xl:max-h-dvh',
        'xl:min-h-0',
      ]),
    )
    // Below xl the rail stacks and the page scrolls as one.
    expect(pane.filter((c) => !c.startsWith('xl:') && /h-/.test(c))).toEqual([])
  })

  it('hides the folded head bar at xl, and keeps it below for the page scroll', () => {
    const head = render(
      <RecordHeader pane stamp={{ kind: 'Company' }} name="Vayu Orbital" />,
    )
    const anchor = classes(head.querySelector('[data-head-anchor]'))
    expect(anchor).toEqual(expect.arrayContaining(['sticky', 'xl:hidden']))
    const document = render(
      <RecordHeader stamp={{ kind: 'Note' }} name="Memo" />,
    )
    expect(classes(document.querySelector('[data-head-anchor]'))).not.toContain(
      'xl:hidden',
    )
  })
})

describe('the tab head', () => {
  it('shows Overview first and uncounted, then the four tabs with their counts, and no Context', () => {
    const doc = record()
    const tabs = Array.from(doc.querySelectorAll('[role="tab"]')).map(
      (t) => t.textContent,
    )
    expect(tabs).toEqual([
      'Overview',
      'Notes2',
      'Interactions1',
      'Files',
      'History7',
    ])
    const overview = doc.querySelector('[role="tab"]')
    expect(overview?.hasAttribute('data-empty')).toBe(false)
    expect(classes(overview)).toContain('text-foreground')
    expect(doc.body.textContent).not.toMatch(/Context/)
    // The record's bar folds, so its line is the tablist's row with `More`.
    const line = doc.querySelector('[role="tablist"]')?.parentElement ?? null
    expect(classes(line)).toContain('h-11')
    // Pinned under the folded head only below `xl`; in the pane it never moves.
    const bar = line?.parentElement ?? null
    expect(classes(bar)).toEqual(
      expect.arrayContaining([
        'bg-bone',
        'shrink-0',
        'max-xl:sticky',
        'md:max-xl:top-12',
      ]),
    )
    expect(classes(bar)).not.toContain('sticky')
    expect(classes(bar)).not.toContain('md:top-12')
  })

  it('draws an empty tab graphite with no count, a closed tab with content in ink', () => {
    const tabs = Array.from(record().querySelectorAll('[role="tab"]'))
    const files = tabs.at(3) ?? null
    expect(files?.hasAttribute('data-empty')).toBe(true)
    expect(classes(files)).toContain('text-graphite')
    expect(classes(files)).not.toContain('opacity-50')
    const history = tabs.at(4) ?? null
    expect(history?.getAttribute('aria-selected')).toBe('false')
    expect(classes(history)).toContain('text-foreground')
    expect(classes(history)).not.toContain('text-graphite')
  })

  it('mounts only the open tab’s view', () => {
    const doc = record('files')
    expect(doc.querySelectorAll('[data-panel]')).toHaveLength(1)
    expect(doc.querySelector('[data-panel="files"]')).not.toBeNull()
    expect(doc.querySelector('[aria-selected="true"]')?.textContent).toBe(
      'Files',
    )
  })
})

describe('which tab opens', () => {
  it('reads ?tab= as a deep link and anything else as none', () => {
    expect(recordSearch.parse({ tab: 'files' })).toEqual({ tab: 'files' })
    expect(recordSearch.parse({ tab: 'Context!' })).toEqual({})
    expect(recordSearch.parse({})).toEqual({})
  })

  it('takes the link, else Overview — no tab is remembered per kind', () => {
    expect(openRecordTab('files')).toBe('files')
    expect(openRecordTab(undefined)).toBe('overview')
    expect(recordSearch.parse({ tab: 'overview' })).toEqual({
      tab: 'overview',
    })
  })

  it('counts what each tab lists', () => {
    expect(
      recordTabCounts({
        notes: {
          filed: [{ id: 'a' }],
          fromMeetings: [],
          mentions: [{ id: 'b' }, { id: 'c' }],
        },
        timeline: [
          { type: 'interaction', id: 'e', threadId: null },
          { type: 'macro' },
          { type: 'attrs' },
        ],
        documents: [],
      }),
    ).toEqual({ notes: 3, interactions: 1, files: 0, history: 2 })
  })

  it('counts Interactions by thread, not by message', () => {
    const timeline = [
      { type: 'interaction', id: 'a', threadId: 't1' },
      { type: 'interaction', id: 'b', threadId: 't1' },
      { type: 'interaction', id: 'c', threadId: null },
      { type: 'macro' },
    ] as const
    const tabs = recordTabCounts({
      notes: { filed: [], fromMeetings: [], mentions: [] },
      timeline,
      documents: [],
    })
    expect(tabs.interactions).toBe(2)
    expect(tabs.history).toBe(1)
  })

  it('counts every note once, with no filter to follow', () => {
    const notes = {
      filed: [{ id: 'memo' }, { id: 'granola' }],
      fromMeetings: [{ id: 'granola' }, { id: 'write-up' }],
      mentions: [{ id: 'aside' }],
    }
    expect(recordTabCounts({ notes, timeline: [], documents: [] }).notes).toBe(
      4,
    )
  })
})

describe('the pipeline stepper', () => {
  it('prints the stage with its days and the stage median', () => {
    const doc = render(
      <StageStepper
        stages={[
          { id: 'lead', label: 'Lead' },
          { id: 'diligence', label: 'Diligence' },
          { id: 'invested', label: 'Invested' },
        ]}
        currentId="diligence"
        days={11}
        median={9}
      />,
    )
    expect(doc.body.textContent).toContain('Diligence 11d · med 9')
  })
})
