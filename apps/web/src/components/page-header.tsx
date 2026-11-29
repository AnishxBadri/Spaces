import type { ReactNode } from 'react'
import {
  HeadActions,
  HeadBar,
  PIN_UNDER_HEAD_BAR,
  useHeadFold,
} from './head-fold'
import { cn } from '#/lib/utils'

/**
 * Page header. Serif title, or a sentence when the page has a state to
 * report; one mono line of what the instrument measured (above as an
 * eyebrow, or below as a readout); `[outline?] [Primary] [···]` right, all
 * 32px on the title's line, keys in their tooltips. Paper, on the 24px page
 * edge, the `···` ending 24px from the right, level with the last control of
 * the content under it; one ink line under, 104px tall at least, so every
 * page's title and line land on the same lines. Scrolled past its title, it
 * folds to `HeadBar`.
 * - `index`: a page of many things. The head is the 48px bar itself
 *   (`BAR_HEAD`), which a record's head shares: the title and any readout on
 *   one line, no eyebrow.
 * - `tabs` is the page's folder bar, set on the bone ground under the line
 *   (`FolderGround`); scrolled, it pins under the head rather than riding
 *   into it. A list's count is on its All tab; a page with no tab bar puts
 *   it in the title (`HeadCount`).
 */
export function PageHeader({
  eyebrow,
  title,
  foldMeta,
  description,
  action,
  tabs,
  index = false,
  titleId,
  className,
}: {
  /** Mono caps line above the title — "Today · Wednesday · 2026-09-10". */
  eyebrow?: ReactNode
  title: ReactNode
  /** Mono beside the title once the head folds: Today's `Thu 15 Oct`. */
  foldMeta?: ReactNode
  /** Mono readout under the title — counts, last touch. Never prose. On an index head it sits on the title's line and truncates first. */
  description?: ReactNode
  action?: ReactNode
  /** The page's `Tabs` bar; pins under the folded bar. */
  tabs?: ReactNode
  /** A page of many things: the 48px head that never folds. */
  index?: boolean | undefined
  /** The title's id, for what it names: a list's table. */
  titleId?: string | undefined
  className?: string
}) {
  const head = useHeadFold(!index)
  if (index) {
    return (
      <>
        <header data-index-head className={cn(BAR_HEAD, PAGE_EDGE, className)}>
          <div className="flex min-w-0 items-baseline gap-5">
            <h1 id={titleId} className={cn('shrink-0', BAR_HEAD_TITLE)}>
              {title}
            </h1>
            {description ? (
              <div className={cn('min-w-0 truncate', BAR_HEAD_READOUT)}>
                {description}
              </div>
            ) : null}
          </div>
          {action ? <BarHeadActions>{action}</BarHeadActions> : null}
        </header>
        {tabs ? (
          <FolderGround pinned="index" data-head-tabs>
            {tabs}
          </FolderGround>
        ) : null}
      </>
    )
  }
  return (
    <>
      <HeadBar fold={head.fold} title={title} meta={foldMeta} />
      <header
        className={cn(
          // One height on every page, the title on one line from the top:
          // moving between pages, the title and the line never jump.
          'flex min-h-26 shrink-0 items-start justify-between gap-4 border-b border-hairline bg-paper pt-7 pb-4',
          PAGE_EDGE,
          className,
        )}
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          {eyebrow ? (
            <div className="mono text-micro leading-3.5 tracking-[0.08em] text-graphite uppercase">
              {eyebrow}
            </div>
          ) : null}
          <h1 ref={head.titleRef} id={titleId} className="title-serif">
            {title}
          </h1>
          {description ? (
            <div className="flex flex-wrap items-baseline gap-x-5 mono text-label text-graphite">
              {description}
            </div>
          ) : null}
        </div>
        {action ? (
          <HeadActions fold={head.fold} slotRef={head.actionsRef}>
            {action}
          </HeadActions>
        ) : null}
      </header>
      {tabs ? (
        <FolderGround pinned data-head-tabs>
          {tabs}
        </FolderGround>
      ) : null}
    </>
  )
}

/**
 * The 48px head of an index page and of a record: the sidebar head's height,
 * so the ink line under it runs level with the sidebar's. It never folds;
 * from `md` it pins at the top, below it scrolls away under the phone top
 * bar.
 */
export const BAR_HEAD =
  'flex h-12 shrink-0 items-center justify-between gap-4 border-b border-hairline bg-paper md:sticky md:top-0 md:z-sticky'

/** The title or a record's name on the 48px head: serif at the head step. */
export const BAR_HEAD_TITLE = 'font-serif text-head font-semibold'

/** The mono readout on the 48px head's baseline: a list's notice, a note's line. */
export const BAR_HEAD_READOUT = 'mono text-label text-graphite'

/**
 * The 48px head's verbs at the right, rendered once: every button steps down
 * to the bar's 26px.
 */
export function BarHeadActions({ children }: { children: ReactNode }) {
  return (
    <div
      data-head-actions
      className="flex shrink-0 items-center gap-2 [&_[data-size=icon]]:w-6.5 [&_[data-slot=button]]:h-6.5"
    >
      {children}
    </div>
  )
}

/**
 * Pins a bar under a 48px head: below `md` the head has scrolled away, so
 * the bar sits under the phone top bar; from `md`, under the head.
 */
export const PIN_UNDER_INDEX_HEAD = 'sticky top-12 z-sticky'

/**
 * `PIN_UNDER_INDEX_HEAD` below `xl` only: a tabbed record's bar, which pins
 * while the page scrolls as one and simply never moves in the fixed pane.
 */
export const PIN_UNDER_INDEX_HEAD_NARROW =
  'max-xl:sticky max-xl:top-12 max-xl:z-sticky'

/** The page edge: the title, and every card's content, sit 24px in. */
export const PAGE_EDGE = 'px-6'

/**
 * A list page: from `md` a fixed pane the height of the view. Nothing in it
 * pins and the window never scrolls; the table's card takes what the head
 * and the bar leave and scrolls its rows inside. Below `md` the page scrolls
 * with the window, as a phone expects: the head scrolls away and the table's
 * column head pins under the top bar (`RecordTable` splits its table there).
 * Pair it with `PageHeader index` and a `PageBody` given `min-h-0`.
 * - `fixed={false}` keeps the same element as a page that scrolls (the
 *   Deals board), so switching shape never remounts what is inside.
 * - `from="xl"`: a tabbed record or a space, a pane only where its rail sits
 *   beside the body; below `xl` the rail stacks over it and the page
 *   scrolls as one.
 */
export function ListPage({
  children,
  fixed = true,
  from = 'md',
}: {
  children: ReactNode
  fixed?: boolean | undefined
  from?: 'md' | 'xl' | undefined
}) {
  return (
    <div
      data-list-page={fixed}
      {...(from === 'xl' ? { 'data-pane-from': 'xl' } : {})}
      className={cn(
        'flex flex-col',
        // The shell's `main` grows its page to content (`flex-1` over an
        // unbounded column), so the cap is a max-height, not only a height.
        fixed &&
          (from === 'xl'
            ? 'xl:h-dvh xl:max-h-dvh xl:min-h-0'
            : 'md:h-dvh md:max-h-dvh md:min-h-0'),
      )}
    >
      {children}
    </div>
  )
}

/**
 * A page's body under its head: the bone ground, filling the view's height,
 * with the 12px gutter round it and cards 12px apart. It holds `Card`s, or a
 * folder's body under a `FolderGround` bar (`pt-0`, so the two join).
 */
export function PageBody({
  children,
  className,
}: {
  children: ReactNode
  className?: string | undefined
}) {
  return (
    <div
      data-page-body
      className={cn('flex flex-1 flex-col gap-3 bg-bone p-3', className)}
    >
      {children}
    </div>
  )
}

/**
 * The ground a page's folder bar stands on: bone, the 12px gutter at the
 * sides and above, so the open tab's left edge is the folder body's under
 * it. `pinned`, it sticks under the folded head bar and its bone hides what
 * scrolls under, so nothing shows through the gutter.
 */
export function FolderGround({
  children,
  pinned = false,
  className,
  ...data
}: {
  children: ReactNode
  /** `index`: under an index head, which scrolls away below `md`. */
  pinned?: boolean | 'index' | undefined
  className?: string | undefined
} & { [k: `data-${string}`]: string | boolean | undefined }) {
  return (
    <div
      {...data}
      className={cn(
        'shrink-0 bg-bone px-3 pt-3',
        pinned === 'index'
          ? PIN_UNDER_INDEX_HEAD
          : pinned && PIN_UNDER_HEAD_BAR,
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * A content card: a paper sheet in a 1px rule box on the ground. Rows and
 * bands inside it inset 11px, so its content lands on the page's 24px edge.
 * A section head that opens it is its own head, on paper.
 */
export function Card({
  children,
  className,
  label,
}: {
  children: ReactNode
  className?: string | undefined
  /** Names the card when no heading inside it does. */
  label?: string | undefined
}) {
  return (
    <section
      data-card
      {...(label === undefined ? {} : { 'aria-label': label })}
      className={cn('flex flex-col card', className)}
    >
      {children}
    </section>
  )
}

/**
 * A page title with its count on the baseline — `Portfolio 12` — for a page
 * with no tab bar to carry it. A number is formatted; anything else as is.
 */
export function HeadCount({
  title,
  count,
}: {
  title: ReactNode
  count: ReactNode
}) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-3">
      {title}
      {count === null || count === undefined || count === false ? null : (
        <span
          data-head-count
          className="tabular shrink-0 mono text-label font-normal text-graphite"
        >
          {typeof count === 'number' ? count.toLocaleString('en-US') : count}
        </span>
      )}
    </span>
  )
}
