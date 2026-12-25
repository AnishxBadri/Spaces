import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SpaceLabelsPanel, aiPickMark } from './space-labels-panel'
import type { SpaceLabelView } from '#/lib/import/mapping'

/**
 * The label panel, server-rendered with no DOM: every label listed with its
 * rows inside one scrolling list, its picker showing the space's path, and
 * the AI's mark on a pick that is still the AI's and nowhere else.
 */

const SPACES = [
  { id: 'fin', path: 'Fintech' },
  { id: 'cool', path: 'Data centers › Cooling' },
]

const label = (
  i: number,
  over: Partial<SpaceLabelView> = {},
): SpaceLabelView => ({
  key: `label ${String(i)}`,
  label: `Label ${String(i)}`,
  rows: 1,
  spaceId: null,
  proposed: null,
  ...over,
})

const render = (labels: Array<SpaceLabelView>) =>
  renderToStaticMarkup(
    <SpaceLabelsPanel
      columnName="Sector"
      labels={labels}
      spaces={SPACES}
      disabled={false}
      onPick={() => undefined}
      onPickMany={async () => undefined}
      onCreate={async () => undefined}
    />,
  )

describe('the label panel', () => {
  it('lists three hundred labels inside one list that scrolls', () => {
    const html = render(Array.from({ length: 300 }, (_, i) => label(i)))
    expect(html.match(/data-space-label="/g)).toHaveLength(300)
    const list = /<ul[^>]*data-space-labels-list[^>]*class="([^"]*)"/.exec(html)
    if (!list) throw new Error('no label list')
    expect(list[1]).toContain('overflow-y-auto')
    expect(list[1]).toContain('max-h-96')
    expect(html).toContain('0 of 300 mapped')
  })

  it('shows a pick by its path, its rows, and marks only the AI’s', () => {
    const html = render([
      label(1, { rows: 12, spaceId: 'cool', proposed: 0.92 }),
      label(2, { rows: 3, spaceId: 'fin' }),
      label(3),
    ])
    expect(html).toContain('Data centers › Cooling')
    expect(html).toContain('12 rows')
    expect(html).toContain('No space')
    expect(html.match(/data-ai-pick=""/g)).toHaveLength(1)
    const marked = html.slice(html.indexOf('data-space-label="label 1"'))
    expect(marked.slice(0, marked.indexOf('</li>'))).toContain('AI · 92%')
    const byHand = html.slice(html.indexOf('data-space-label="label 2"'))
    expect(byHand.slice(0, byHand.indexOf('</li>'))).not.toContain('AI ·')
    expect(html).toContain('2 of 3 mapped')
  })

  it('reads the mark as a whole percentage', () => {
    expect(aiPickMark(0.8)).toBe('AI · 80%')
    expect(aiPickMark(0.876)).toBe('AI · 88%')
  })
})
