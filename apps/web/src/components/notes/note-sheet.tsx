import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { DitherShadow } from '#/components/dither'
import type { NoteHeading } from '#/lib/notes/outline'
import { cn } from '#/lib/utils'

/**
 * A note as one sheet of paper, the same on its page and in its window:
 * paper in a 1px ink outline, a pine rule 64px in setting off the margin,
 * the letterhead, the closing rule, then the text.
 * - Every line of the sheet is a `SheetLine`: a margin cell left of the
 *   rule, then the text cell 24px in from it. Below `md` the margin and the
 *   rule go and the text stands on the 24px edge.
 * - The text keeps its measure block by block (`[data-sheet-text]` in the
 *   stylesheet), so a table runs on to the sheet's right edge, and the
 *   editor's side menu stands in the margin.
 * - Nothing from the text up to the page's scroller clips: BlockNote's
 *   floating sheets, side menu, table handles and drag preview draw outside
 *   the text column.
 */
export function NoteSheet({
  head,
  headMargin,
  underTitle,
  rule,
  editor,
  sections = [],
  afterText,
  shadow = true,
}: {
  /** The letterhead: the stamp and the date, the title, the byline. */
  head: ReactNode
  /** In the margin beside the letterhead. */
  headMargin?: ReactNode
  /**
   * Under the title, before the closing rule: `SheetLine` rows, each with
   * its own margin cell.
   */
  underTitle?: ReactNode
  /** What closes the head: a memo's double ink rule, or a note's single one. */
  rule: 'double' | 'single'
  editor: ReactNode
  /** Headings to number in the margin, each beside its own block. */
  sections?: ReadonlyArray<NoteHeading>
  /** After the text, still on the sheet: `SheetLine` rows or plain content. */
  afterText?: ReactNode
  /**
   * The pine dither shadow the open sheet casts. Off in a window, whose own
   * solid shadow lifts it.
   */
  shadow?: boolean
}) {
  return (
    <div data-note-sheet className="relative flex min-w-0 flex-1 flex-col">
      {shadow ? (
        <DitherShadow data-sheet-shadow className="top-2 left-2 size-full" />
      ) : null}
      <article
        data-sheet-paper
        className="relative flex flex-1 flex-col border border-hairline bg-paper"
      >
        <span
          aria-hidden
          data-sheet-rule
          className="pointer-events-none absolute inset-y-0 left-0 hidden w-16 border-r border-primary md:block"
        />
        <SheetLine margin={headMargin} className="pt-9">
          {head}
        </SheetLine>
        {underTitle}
        <SheetLine>
          <div
            data-sheet-close={rule}
            className={cn(
              'border-t border-hairline',
              // Rows under the title end on the rule; a bare title stands off it.
              (underTitle ?? null) === null && 'mt-5',
              rule === 'double' && 'h-1 border-b',
            )}
          />
        </SheetLine>
        <div className="relative flex flex-1">
          <div data-sheet-margin className="hidden w-16 shrink-0 md:block" />
          {sections.length === 0 ? null : (
            <SectionNumbers sections={sections} />
          )}
          <div
            data-sheet-text
            className="min-w-0 flex-1 pt-7 pr-6 pb-11 pl-6 md:pr-14"
          >
            <div className="prose-note">{editor}</div>
          </div>
        </div>
        {afterText}
      </article>
    </div>
  )
}

/**
 * One line of a note sheet: its margin cell left of the pine rule, then its
 * text cell on the text's left edge and the sheet's right one.
 */
export function SheetLine({
  margin,
  children,
  className,
}: {
  margin?: ReactNode
  children: ReactNode
  /** The text cell's own spacing. */
  className?: string | undefined
}) {
  return (
    <div data-sheet-line className="flex">
      <div data-sheet-margin className="relative hidden w-16 shrink-0 md:block">
        {margin}
      </div>
      <div className={cn('min-w-0 flex-1 pr-6 pl-6 md:pr-14', className)}>
        {children}
      </div>
    </div>
  )
}

/** Where a section number stands: level with its heading's first line. */
type Spot = { id: string; number: number; top: number; height: number }

const sameSpots = (a: ReadonlyArray<Spot>, b: ReadonlyArray<Spot>) =>
  a.length === b.length &&
  a.every((s, i) => {
    const o = b[i]
    return (
      s.id === o.id &&
      s.number === o.number &&
      s.top === o.top &&
      s.height === o.height
    )
  })

/**
 * The section numbers in the margin, each centred on its heading's first
 * line, right against the rule.
 * - Measured from the editor's own blocks (`data-id`) against the text line
 *   the list stands in, again whenever the text changes or the line
 *   resizes, since a paragraph above a heading moves it without changing
 *   the headings. A heading not yet drawn has no number until it is.
 * - The line is read as the list's parent: a parent's ref is not yet set
 *   when a child's layout effect runs.
 */
function SectionNumbers({
  sections,
}: {
  sections: ReadonlyArray<NoteHeading>
}) {
  const list = useRef<HTMLOListElement>(null)
  const [spots, setSpots] = useState<ReadonlyArray<Spot>>([])

  useLayoutEffect(() => {
    const el = list.current?.parentElement
    if (el === null || el === undefined) return
    let frame = 0
    const measure = () => {
      frame = 0
      const blocks = new Map<string, Element>()
      // The first element by an id is the block's own, before its children.
      for (const b of el.querySelectorAll('[data-id]')) {
        const id = b.getAttribute('data-id')
        if (id !== null && !blocks.has(id)) blocks.set(id, b)
      }
      const base = el.getBoundingClientRect().top
      const next = sections.flatMap((s): Array<Spot> => {
        const text = blocks.get(s.id)?.querySelector('.bn-inline-content')
        if (text === null || text === undefined) return []
        const box = text.getBoundingClientRect()
        const lead = Number.parseFloat(getComputedStyle(text).lineHeight)
        return [
          {
            id: s.id,
            number: s.number,
            top: Math.round(box.top - base),
            height: Number.isFinite(lead) ? lead : box.height,
          },
        ]
      })
      setSpots((prev) => (sameSpots(prev, next) ? prev : next))
    }
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(measure)
    }
    measure()
    const resized = new ResizeObserver(later)
    resized.observe(el)
    const changed = new MutationObserver(later)
    changed.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      resized.disconnect()
      changed.disconnect()
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [sections])

  return (
    <ol
      ref={list}
      aria-hidden
      data-sheet-sections
      className="pointer-events-none absolute inset-y-0 left-0 hidden w-16 md:block"
    >
      {spots.map((s) => (
        <li
          key={s.id}
          data-section={s.number}
          style={{ top: s.top, height: s.height }}
          className="absolute inset-x-0 flex items-center justify-end pr-1.5 mono text-micro text-graphite"
        >
          {s.number}
        </li>
      ))}
    </ol>
  )
}
