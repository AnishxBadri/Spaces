import { useEffect, useState } from 'react'
import type { NoteHeading } from '#/lib/notes/outline'
import { cn } from '#/lib/utils'

/**
 * The rail's `Outline`: one row per heading, numbered in reading order, the
 * heading in view in medium weight. A row scrolls the page to its heading,
 * clear of the pinned bar. A note with no headings shows none.
 * - Headings are found by the editor's own blocks (`data-id`, the heading's
 *   id) under the sheet's text, the way the margin's numbers find them.
 */
export function NoteOutline({
  headings,
}: {
  headings: ReadonlyArray<NoteHeading>
}) {
  const active = useHeadingInView(headings)
  if (headings.length === 0) return null
  return (
    <section data-rail-section="outline" className="flex flex-col">
      <h3 className="border-b border-hairline pb-1.5 label-caps text-graphite">
        Outline
      </h3>
      <ol>
        {headings.map((h) => {
          const on = h.id === active
          return (
            <li key={h.id}>
              <button
                type="button"
                data-outline-heading={h.id}
                {...(on ? { 'aria-current': 'location' as const } : {})}
                onClick={() => scrollToHeading(h.id)}
                className="focus-ring flex h-8 w-full min-w-0 items-center gap-2.5 border-b border-rule text-left hover:text-foreground"
              >
                <span
                  className={cn(
                    'w-2.5 shrink-0 mono text-micro',
                    on ? 'text-foreground' : 'text-graphite',
                  )}
                >
                  {h.number}
                </span>
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-ui',
                    on ? 'font-medium text-foreground' : 'text-graphite',
                  )}
                >
                  {h.text || 'Untitled'}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

/** Below the pinned bar, the gap a heading lands at and is read in view from. */
const CLEARANCE = 24

/** A heading's block in the editor: the first element carrying its id. */
function headingBlock(id: string): Element | null {
  const text = document.querySelector('[data-sheet-text]')
  if (text === null) return null
  for (const el of text.querySelectorAll('[data-id]'))
    if (el.getAttribute('data-id') === id) return el
  return null
}

/** Where the readable page starts: the pinned bar's foot, or the top. */
function barFoot(): number {
  return (
    document.querySelector('[data-note-bar]')?.getBoundingClientRect().bottom ??
    0
  )
}

/** The element that scrolls the heading, or null for the window. */
function scrollerOf(el: Element): HTMLElement | null {
  for (let at = el.parentElement; at !== null; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at)
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      at.scrollHeight > at.clientHeight
    )
      return at
  }
  return null
}

/** Scroll the page so the heading stands just under the pinned bar. */
export function scrollToHeading(id: string): void {
  const block = headingBlock(id)
  if (block === null) return
  const top = block.getBoundingClientRect().top - barFoot() - CLEARANCE
  const behavior: ScrollBehavior = window.matchMedia(
    '(prefers-reduced-motion: reduce)',
  ).matches
    ? 'auto'
    : 'smooth'
  const scroller = scrollerOf(block)
  if (scroller === null) window.scrollBy({ top, behavior })
  else scroller.scrollBy({ top, behavior })
}

/**
 * The id of the heading being read: the last one whose top has reached the
 * reading line under the bar, the first while none has, and the last once
 * the page is at its foot (a short last section never reaches the line).
 */
function useHeadingInView(headings: ReadonlyArray<NoteHeading>) {
  const [active, setActive] = useState<string | null>(null)
  useEffect(() => {
    let frame = 0
    const measure = () => {
      frame = 0
      const line = barFoot() + CLEARANCE + 1
      let at: string | null = headings.at(0)?.id ?? null
      let lastSeen: string | null = null
      for (const h of headings) {
        const block = headingBlock(h.id)
        if (block === null) continue
        const { top } = block.getBoundingClientRect()
        if (top <= line) at = h.id
        if (top < window.innerHeight) lastSeen = h.id
      }
      const root = document.scrollingElement
      const atFoot =
        root !== null &&
        root.scrollHeight > root.clientHeight &&
        Math.ceil(root.scrollTop + root.clientHeight) >= root.scrollHeight
      setActive(atFoot && lastSeen !== null ? lastSeen : at)
    }
    const later = () => {
      if (frame === 0) frame = requestAnimationFrame(measure)
    }
    measure()
    // Capture: the page scrolls as one page, but a scroller of its own
    // anywhere above the sheet reaches here too.
    document.addEventListener('scroll', later, { capture: true, passive: true })
    window.addEventListener('resize', later)
    return () => {
      document.removeEventListener('scroll', later, { capture: true })
      window.removeEventListener('resize', later)
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [headings])
  return active
}
