import { Link, useRouter } from '@tanstack/react-router'
import { createContext, useContext, useEffect } from 'react'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { icon, Time } from '#/components/icons'
import { EmptyRow, SectionHead } from '#/components/ledger-section'
import {
  BAR_HEAD,
  BAR_HEAD_READOUT,
  BAR_HEAD_TITLE,
  BarHeadActions,
  Card,
  PAGE_EDGE,
  PageBody,
} from '#/components/page-header'
import { Twinkle } from '#/components/twinkle'
import { Button } from '#/components/ui/button'
import { Stamp } from '#/components/ui/stamp'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '#/components/ui/tooltip'
import type { StampProps } from '#/components/ui/stamp'
import type { ShownReadout } from '#/lib/records/overview'
import { cn } from '#/lib/utils'
import { failureLine } from '#/lib/failures'

/**
 * Record page anatomy. Header: the 48px bar an index page has, on one line —
 * the mark, the serif name, the kind's stamp, the suffix and badges, a mono
 * line — with the verbs at the right, one rule under, no readout strip.
 * Body: `RecordBody details=… groups` — on the bone ground, the 320px rail
 * left with no box (the attribute rows, then the relationship groups), the
 * record's folder right, Overview first. At `xl` a tabbed record is a fixed
 * pane: the folder runs to the window's foot and the rail and the open tab
 * each scroll on their own. Every part is markup only; the pages keep their
 * data and handlers.
 */

/**
 * One cell of the readout strip: a number or a date, never a word.
 * - `muted` is graphite: a zero, or nothing to measure. A bare `—` reads
 *   graphite without asking.
 * - `bad` is crimson, for a value past its threshold.
 * - `warn` is amber, for a nonzero value worth a look but not yet bad.
 */
export type RecordReadout = {
  label: ReactNode
  value: ReactNode
  tone?: 'muted' | 'bad' | 'warn' | undefined
  /**
   * A figure rather than a number — a bar with its labels: the cell takes
   * twice the width and draws `value` as given.
   */
  figure?: boolean | undefined
  /** The list the number was counted from; the cell becomes its link. */
  to?: string | undefined
  /** Search params for `to`, when the count is of a filtered list. */
  search?: Record<string, string> | undefined
  /** A toggle on the page's list rather than a link: the cell is a button. */
  press?: { pressed: boolean; onPress: () => void } | undefined
}

/**
 * What follows a record's name on its line: a parent path in mono micro
 * (`Spaces / Fintech`), or a person's role in sans (`Partner · Flent`).
 */
export type RecordSuffix = { path: ReactNode } | { role: ReactNode }

export function RecordHeader({
  stamp,
  suffix,
  actions,
  mark,
  name,
  nameField,
  archived = false,
  badges,
  stampAside,
  meta,
  className,
}: {
  /** The page's one stamp, after the name. */
  stamp: StampProps
  suffix?: RecordSuffix | undefined
  actions?: ReactNode
  /** The record's mark, drawn at 16px. */
  mark?: ReactNode
  name: ReactNode
  /**
   * Rename in place: drawn where the name is, on the same line at the same
   * step, and sizing itself to what is typed.
   */
  nameField?: ReactNode
  /** An archived record: the name goes graphite. */
  archived?: boolean
  badges?: ReactNode
  /** An outlined state stamp beside the kind's: a private note's. */
  stampAside?: ReactNode
  /** The one mono line after the rest: who wrote it, when, from where. */
  meta?: ReactNode
  /** The head's left edge, where the page's body holds a wider one. */
  className?: string | undefined
}) {
  return (
    <header className={cn(BAR_HEAD, PAGE_EDGE, className)}>
      <HeadLine
        mark={mark}
        stamp={
          <>
            <Stamp {...stamp} />
            {stampAside}
          </>
        }
        heading={
          <h1
            {...(typeof name === 'string' && nameField === undefined
              ? { title: name }
              : {})}
            className={cn(
              'min-w-0',
              BAR_HEAD_TITLE,
              nameField === undefined && 'truncate',
              archived && 'text-graphite',
            )}
          >
            {nameField ?? name}
          </h1>
        }
      >
        {suffix === undefined ? null : (
          <span
            data-suffix
            className={cn(
              'min-w-0 truncate text-graphite',
              'path' in suffix ? 'mono text-micro' : 'text-ui',
            )}
          >
            {'path' in suffix ? suffix.path : suffix.role}
          </span>
        )}
        {badges === undefined || badges === null ? null : (
          <span data-head-badges className="flex shrink-0 items-center gap-2">
            {badges}
          </span>
        )}
        {meta === undefined ? null : (
          <span
            data-head-meta
            className={cn('min-w-0 flex-1 truncate', BAR_HEAD_READOUT)}
          >
            {meta}
          </span>
        )}
      </HeadLine>
      {actions ? <BarHeadActions>{actions}</BarHeadActions> : null}
    </header>
  )
}

/**
 * A record head's one line: the mark, the name, the stamps, then the rest.
 * What gives way when the verbs leave too little room is settled by flex
 * alone, in order: the rest takes only the room the name and the stamps
 * leave (a zero basis), and in it the mono line is last to claim room, then
 * the suffix truncates while the badges hold. The name truncates only once
 * the rest is gone and it still does not fit.
 */
function HeadLine({
  mark,
  heading,
  stamp,
  children,
}: {
  mark?: ReactNode
  heading: ReactNode
  stamp: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-1 items-baseline gap-3">
      {mark === undefined || mark === null ? null : (
        <span
          data-head-mark
          className="flex size-4 shrink-0 items-center justify-center self-center"
        >
          {mark}
        </span>
      )}
      {heading}
      <span data-head-stamps className="flex shrink-0 gap-2 self-center">
        {stamp}
      </span>
      {/* Clipped sideways only, so a focus ring above or below still shows. */}
      <span className="flex min-w-0 flex-1 items-baseline gap-3 overflow-x-clip">
        {children}
      </span>
    </div>
  )
}

/**
 * A record head while its page loads, for a route's `pendingComponent`: the
 * same 48px bar, the mark twinkling, the title graphite, the stamp, and no
 * verbs.
 */
export function RecordHeadPending({ kind }: { kind: string }) {
  return (
    <div className="flex min-h-full flex-col">
      <header data-record-pending className={cn(BAR_HEAD, PAGE_EDGE)}>
        <HeadLine
          mark={<Twinkle label={`Loading the ${kind.toLowerCase()}`} />}
          heading={
            <h1
              className={cn('min-w-0 truncate text-graphite', BAR_HEAD_TITLE)}
            >
              Loading…
            </h1>
          }
          stamp={<Stamp kind={kind} />}
        />
      </header>
    </div>
  )
}

/**
 * A record head with no record under it: the state in graphite where the
 * name would stand and the stamp after it, when the route names its kind, on
 * the record's 48px bar. With no stamp it is the app-wide fallback, which
 * keeps the page head's 104px, so the rule lands where Today's does.
 */
function RecordStateHead({
  stamp,
  title,
}: {
  stamp: ReactNode
  title: string
}) {
  const heading = (
    <h1 className={cn('min-w-0 truncate text-graphite', BAR_HEAD_TITLE)}>
      {title}
    </h1>
  )
  return stamp === null ? (
    <header
      data-record-state
      className="flex min-h-26 shrink-0 items-start border-b border-hairline bg-paper px-6 pt-7 pb-4"
    >
      <h1 className="min-w-0 truncate title-serif text-graphite">{title}</h1>
    </header>
  ) : (
    <header data-record-state className={cn(BAR_HEAD, PAGE_EDGE)}>
      <HeadLine heading={heading} stamp={stamp} />
    </header>
  )
}

/** The one card under a state head: a single row, its way out at the right. */
const STATE_ROW =
  'flex min-h-ledger-row items-center gap-3 px-(--inset) py-1.5 text-ui'

/**
 * A route's not-found screen: the kind's outlined stamp, `Not found`, and one
 * card that says why and leads back to the list. With no `kind` it is the
 * app-wide fallback for any path or record that is not there, back to Today.
 */
export function RecordGone({
  kind,
  listTo = '/today',
  listLabel = 'Open Today',
}: {
  kind?: string | undefined
  listTo?: string | undefined
  listLabel?: string | undefined
}) {
  return (
    <div className="flex min-h-full flex-col">
      <RecordStateHead
        title="Not found"
        stamp={
          kind === undefined ? null : (
            <span data-stamp="gone" className="stamp stamp-outline">
              {kind}
            </span>
          )
        }
      />
      <PageBody>
        <Card label="Not found">
          <div data-record-gone className={STATE_ROW}>
            <span className="min-w-0 flex-1">
              It was deleted, or the link is wrong.
            </span>
            <Button size="sm" variant="outline" asChild>
              <Link to={listTo}>{listLabel}</Link>
            </Button>
          </div>
        </Card>
      </PageBody>
    </div>
  )
}

/**
 * A route's error screen: the kind's stamp, `Couldn't load`, and one card
 * with Retry, which re-runs the route's loaders. The error goes to the
 * console; the page says only `failureLine`'s sentence, the kind's or the
 * failure's area's, since a raw message is a stack's vocabulary.
 */
export function RecordLoadFailed({
  kind,
  error,
}: {
  kind?: string | undefined
  error: unknown
}) {
  const router = useRouter()
  useLoggedRouteError(error)
  return (
    <div className="flex min-h-full flex-col">
      <RecordStateHead
        title="Couldn't load"
        stamp={kind === undefined ? null : <Stamp kind={kind} />}
      />
      <PageBody>
        <Card label="Couldn't load">
          <div role="alert" data-record-load-failed className={STATE_ROW}>
            <span aria-hidden className="size-2 shrink-0 bg-destructive" />
            <span className="min-w-0 flex-1">{failureLine(error, kind)}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void router.invalidate()}
            >
              Retry
            </Button>
          </div>
        </Card>
      </PageBody>
    </div>
  )
}

/** Logs a route's caught error once per error, for a screen that hides it. */
export function useLoggedRouteError(error: unknown) {
  useEffect(() => {
    console.error(error)
  }, [error])
}

/**
 * The readout strip: equal cells on rules under a hairline, the
 * value in mono over a sentence-case label. The record head draws it, so do
 * Cmd-K's preview of a record and Today's head.
 * - A cell with `to` is a link to the list it counted; hover inks the label.
 * - A cell with `press` is a toggle button (`aria-pressed`) on the page's own
 *   list; pressed, its label inks.
 * - `pane` sets the values a size down, so three fit the preview pane's
 *   width without clipping a day and its age.
 * - `fixed` cells are 240px each rather than sharing the width.
 */
export function ReadoutStrip({
  readouts,
  size = 'page',
  fixed = false,
  boxed = false,
  className,
}: {
  readouts: ReadonlyArray<RecordReadout>
  size?: 'page' | 'pane' | undefined
  fixed?: boolean | undefined
  /** A card of equal cells, ruled all round, for a page of boxed sections. */
  boxed?: boolean | undefined
  className?: string | undefined
}) {
  return (
    <div
      data-readouts
      className={cn(
        'flex h-16 overflow-x-auto',
        boxed ? 'h-18 card' : 'border-t border-hairline',
        className,
      )}
    >
      {readouts.map((r, i) => {
        const cls = cn(
          'flex min-w-28 basis-0 flex-col justify-center gap-0.5 border-r border-rule last:border-r-0',
          size === 'pane' ? 'px-3' : boxed ? 'px-(--inset)' : 'px-4',
          boxed
            ? 'flex-1'
            : fixed
              ? 'w-60 flex-none first:pl-0'
              : r.figure
                ? 'max-w-110 flex-2 first:pl-0'
                : 'max-w-55 flex-1 first:pl-0',
        )
        const inner = (
          <>
            {r.figure ? (
              <div className="flex h-6.5 min-w-0 items-end">{r.value}</div>
            ) : (
              <span
                className={cn(
                  'truncate mono leading-6.5',
                  size === 'pane' ? 'text-title' : 'text-page',
                  r.tone === 'bad'
                    ? 'text-destructive'
                    : r.tone === 'warn'
                      ? 'text-warning'
                      : r.tone === 'muted' || r.value === '—'
                        ? 'text-graphite'
                        : 'text-foreground',
                )}
              >
                {r.value}
              </span>
            )}
            <span
              className={cn(
                'truncate text-label text-graphite',
                (r.to !== undefined || r.press !== undefined) &&
                  'group-hover:text-foreground',
                r.press?.pressed === true && 'text-foreground',
              )}
            >
              {r.label}
            </span>
          </>
        )
        if (r.press !== undefined)
          return (
            <button
              key={i}
              type="button"
              aria-pressed={r.press.pressed}
              onClick={r.press.onPress}
              className={cn(cls, 'group focus-ring-inset text-left')}
            >
              {inner}
            </button>
          )
        return r.to === undefined ? (
          <div key={i} className={cls}>
            {inner}
          </div>
        ) : (
          <Link
            key={i}
            to={r.to}
            // Spread: a cell with no filter passes no `search` at all.
            {...(r.search ? { search: r.search } : {})}
            className={cn(cls, 'group focus-ring-inset')}
          >
            {inner}
          </Link>
        )
      })}
    </div>
  )
}

/**
 * A counted cell: a zero reads graphite, and a tone colours only a nonzero
 * count.
 */
export type CountCell = {
  label: ReactNode
  value: number
  tone?: 'bad' | 'warn' | undefined
  to?: string | undefined
  search?: Record<string, string> | undefined
}

export function countReadout({
  value,
  tone,
  ...cell
}: CountCell): RecordReadout {
  const shown = value === 0 ? 'muted' : tone
  return {
    ...cell,
    value: String(value),
    ...(shown === undefined ? {} : { tone: shown }),
  }
}

/**
 * A head at preview size, for Cmd-K's pane: the stamp, then the glyph and
 * the name in serif, what sits under the name, and the rule, as the
 * record page's head closes.
 */
export function PreviewHead({
  stamp,
  working = false,
  mark,
  name,
  children,
}: {
  /** The kind; an object's head has none. */
  stamp?: string | undefined
  /** Still reading: the Twinkle at the head's right. */
  working?: boolean
  mark?: ReactNode
  name: string
  /** Under the name: a company's domain. */
  children?: ReactNode
}) {
  return (
    <div className="flex flex-col gap-2 border-b border-rule px-5 pt-4 pb-3">
      {stamp !== undefined || working ? (
        <div className="flex items-center justify-between gap-3">
          {stamp === undefined ? <span /> : <Stamp kind={stamp} />}
          {working ? <Twinkle label="Loading" /> : null}
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-2">
        {mark}
        <h2 className="min-w-0 truncate font-serif text-page font-semibold">
          {name || 'Untitled'}
        </h2>
      </div>
      {children}
    </div>
  )
}

/**
 * Body, on the bone ground in the 12px gutter. With `details` it is the
 * tabbed record: the rail left, printed straight on the ground with no box
 * and its content on the 24px edge, scrolling in its own full-height column
 * on wide screens; then `children` — the record's folder — taking the rest
 * and the height. Below `xl` the two stack and the page scrolls as one.
 * - `groups`: a record's or a space's rail of `RailGroup`s, `gap-3` apart.
 *   Without it, a column of edge-to-edge `RailSection`s.
 * - Without `details`, the older shape the term and holding pages keep:
 *   the page left, a `rail` right, both on the ground.
 */
export function RecordBody({
  children,
  rail,
  details,
  groups = false,
}: {
  children: ReactNode
  rail?: ReactNode
  details?: ReactNode
  groups?: boolean | undefined
}) {
  if (details !== undefined) {
    return (
      <div
        data-record-body="details"
        className="flex min-h-0 flex-1 flex-col gap-3 bg-bone p-3 xl:flex-row"
      >
        <aside
          aria-label="Details"
          data-record-rail
          className={cn(
            'flex w-full shrink-0 flex-col px-3 xl:h-full xl:w-80 xl:overflow-y-auto',
            groups && 'gap-3 pt-2 pb-4',
          )}
        >
          {details}
        </aside>
        <div
          data-record-view
          className="flex min-w-0 flex-1 flex-col xl:min-h-0"
        >
          {children}
        </div>
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 bg-bone p-3 xl:flex-row">
      <div className="flex min-w-0 flex-1 flex-col gap-3">{children}</div>
      {rail ? (
        <aside className="flex w-full shrink-0 flex-col gap-3 xl:sticky xl:top-15 xl:max-h-[calc(100dvh-4.5rem)] xl:w-90 xl:self-start xl:overflow-y-auto">
          {rail}
        </aside>
      ) : null}
    </div>
  )
}

/** A section of the page: the bone head band (sentence-case title, mono
 *  meta beside it), then its content on paper. */
export function RecordSection({
  label,
  meta,
  children,
  className,
}: {
  label: ReactNode
  meta?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn('flex flex-col', className)}>
      <SectionHead title={label} count={meta} />
      {children}
    </section>
  )
}

/**
 * The attribute rows at the head of the details column, printed on the rail's
 * ground: no box and no label column, a rule over the first row and under
 * each. Rows are `PropertyCell`s (RailField renders one).
 */
export function PropertyGrid({ children }: { children: ReactNode }) {
  return (
    <div className="group/grid flex flex-col gap-1">
      <div data-property-grid className="flex flex-col border-t border-rule">
        {children}
      </div>
      {/* Shown only while a cell's field has the caret. */}
      <p
        data-edit-hint
        className="hidden mono text-micro whitespace-pre text-graphite group-has-[:is(input,textarea):focus]/grid:block"
      >
        {'↵ save   esc revert   ⇥ next cell'}
      </p>
    </div>
  )
}

/**
 * A rejected write reads crimson in place for two seconds, then returns to
 * rest. Three phases, because the
 * hold and the leaving are different things: `rest` draws nothing, `hold` is
 * the crimson, `leaving` is the 120ms fade off it.
 */
export type RejectPhase = 'rest' | 'hold' | 'leaving'

/** How long the cell reads crimson, the fade out included. */
export const REJECT_HOLD_MS = 2000
/** The fade off it — the tail of the hold, not time added to it. */
export const REJECT_LEAVE_MS = 120

/**
 * The crimson the cell wears while a write is being refused. It is a pane, not
 * a border on the cell itself: a border would move the cell's content by a
 * pixel, and the No-Shift Rule has no exceptions. It arrives at full strength
 * — the snap-back is instant, there is nothing to animate into — and leaves on
 * opacity alone, so the Compositor Rule holds and `prefers-reduced-motion`
 * takes the fade to nothing while the two-second hold, which is a state and
 * not a motion, still happens.
 */
export function rejectPaneClass(phase: RejectPhase): string {
  return cn(
    'pointer-events-none absolute inset-0 border border-destructive transition-opacity duration-[120ms] ease-out-quart',
    phase === 'leaving' ? 'opacity-0' : 'opacity-100',
  )
}

/**
 * The rail's 104px label lane: 8px over a 16px line, so a label's first line
 * sits on the centre of the 32px value box beside it.
 */
export const PROPERTY_LABEL_LANE = 'w-26 shrink-0 py-2'

/**
 * Where a value's text starts in its lane: a field editor's padding plus the
 * 1px border its trigger draws.
 */
export const PROPERTY_VALUE_INSET = 'px-2.25'

/**
 * One attribute row: the 104px label lane, then the value taking the rest,
 * 32px at least, on a rule. The label wraps rather than truncates; the value
 * grows downward, never sideways, when its editor opens.
 * - `wide`: a mono value that drops under its label, full width, when it
 *   does not fit beside it — a long domain, email or url.
 */
export function PropertyCell({
  label,
  children,
  below,
  className,
  wide = false,
  reject = 'rest',
}: {
  label: ReactNode
  children: ReactNode
  /** An error or hint line under the value. */
  below?: ReactNode
  className?: string
  wide?: boolean | undefined
  /** The cell's rejected-write phase; `RailField` owns the clock. */
  reject?: RejectPhase | undefined
}) {
  return (
    <div
      data-property-row
      className={cn(
        'relative flex min-w-0 flex-wrap items-start gap-x-2 border-b border-rule',
        className,
      )}
    >
      {reject === 'rest' ? null : (
        <span aria-hidden className={rejectPaneClass(reject)} />
      )}
      {/* 8px over a 16px line: the label's first line sits on the centre of
          the value's 32px box, however tall the value grows. */}
      <div
        data-property-label
        className={cn(
          PROPERTY_LABEL_LANE,
          'flex items-start gap-1 text-label break-words text-graphite',
        )}
      >
        {label}
      </div>
      {/* `wide` sizes the value to its content, so a flex wrap puts one that
          does not fit on its own line; otherwise it takes what is left. */}
      <div
        data-property-value
        className={cn(
          'flex min-h-8 min-w-0 flex-col justify-center text-ui',
          wide ? 'flex-auto' : 'flex-1',
        )}
      >
        {children}
        {below ? <div className="px-2.25 pb-1">{below}</div> : null}
      </div>
    </div>
  )
}

/** The name of the empty `RailSection` a composer row sits in, if any. */
const EmptySection = createContext<string | null>(null)

/**
 * A rail section on bone: sentence-case title at the title step, mono
 * meta right, rows on rules. The rail is already bone, so no band.
 * - `empty`: the section holds nothing, so it is one `Name +` row — the
 *   head goes and the section's `DetailsAddRow` draws as its `EmptyRow`.
 */
export function RailSection({
  label,
  meta,
  empty = false,
  caps = false,
  ground = false,
  children,
  className,
}: {
  label: string
  meta?: ReactNode
  empty?: boolean | undefined
  /** A group label rather than a title: mono caps graphite (`FILED ON`). */
  caps?: boolean | undefined
  /**
   * Beside a page body on the bone ground, inside its 12px gutter: a 12px
   * inset lands the content on the page's 24px edge. Otherwise the section
   * is its own panel's edge and takes the full 24px.
   */
  ground?: boolean | undefined
  children: ReactNode
  className?: string
}) {
  if (empty)
    return (
      <section
        aria-label={label}
        className={cn(
          // The row's own 12px inset lands its name on the titles' 24px.
          'flex flex-col border-b border-hairline px-3 last:border-b-0',
          className,
        )}
      >
        <EmptySection.Provider value={label}>{children}</EmptySection.Provider>
      </section>
    )
  return (
    <section
      className={cn(
        'flex flex-col border-b border-hairline py-4 last:border-b-0',
        ground ? 'px-3' : 'px-6',
        className,
      )}
    >
      <div className="flex items-baseline justify-between gap-3 pb-2">
        <h2
          className={cn(
            'min-w-0 truncate',
            caps
              ? 'label-caps text-graphite'
              : 'text-title font-medium text-foreground',
          )}
        >
          {label}
        </h2>
        {meta ? (
          <div className="flex items-baseline gap-3 mono text-micro text-graphite">
            {meta}
          </div>
        ) : null}
      </div>
      {children}
    </section>
  )
}

/**
 * A group in a record's rail — Team, Associated deals, Spaces, Waiting: its
 * name in sans graphite with a `+` (or, with nothing to add, its count) at
 * the right, then its rows on rules.
 * - `add` wraps a trigger in whatever adds a row (a popover, a window):
 *   the head's `+`, or the group's one `Name +` row while it is empty.
 * - Empty with nothing to add, the group draws nothing.
 * - `change` names a group that holds one value its control swaps rather
 *   than adds to (a deal's Company): the head draws the swap glyph, named and
 *   tipped with it, in place of the `+`.
 */
export function RailGroup({
  label,
  count,
  empty = false,
  add,
  change,
  all,
  children,
}: {
  label: string
  count?: ReactNode
  empty?: boolean | undefined
  add?: ((trigger: ReactElement) => ReactNode) | undefined
  change?: string | undefined
  /** Before the `+`: the group's way to its full list (`All n ›`). */
  all?: ReactNode
  children?: ReactNode
}) {
  if (empty)
    return add ? (
      <section aria-label={label} className="flex flex-col">
        {add(<EmptyRow name={label} />)}
      </section>
    ) : null
  return (
    <section aria-label={label} className="flex flex-col">
      <div className="flex h-7 items-center justify-between gap-3">
        <h2 className="min-w-0 truncate text-ui text-graphite">{label}</h2>
        {all === undefined ? null : (
          <span className="ml-auto flex shrink-0 items-center">{all}</span>
        )}
        {add ? (
          add(
            change === undefined ? (
              <button
                type="button"
                aria-label={`Add to ${label}`}
                className="focus-ring flex size-6 shrink-0 items-center justify-center text-title text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground"
              >
                +
              </button>
            ) : (
              <ChangeButton label={change} />
            ),
          )
        ) : count === undefined ? null : (
          <span className="tabular mono text-micro text-graphite">{count}</span>
        )}
      </div>
      <ul className="flex flex-col border-t border-rule">{children}</ul>
    </section>
  )
}

/**
 * A `RailGroup` head's swap control, its name in its tooltip. What a
 * wrapping trigger's `asChild` hands it (the ref, the click, the state)
 * goes on to the button, or the popover never opens.
 */
function ChangeButton({
  label,
  ...props
}: ComponentProps<'button'> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-rail-change
          {...props}
          className="focus-ring flex size-6 shrink-0 items-center justify-center text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground"
        >
          <icon.swap aria-hidden className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** One row of a `RailGroup`: 32px, sans ink, on a rule. */
export function RailGroupRow({
  children,
  className,
}: {
  children: ReactNode
  className?: string | undefined
}) {
  return (
    <li
      className={cn(
        'group/row flex h-8 min-w-0 items-center gap-2.5 border-b border-rule text-ui text-foreground',
        className,
      )}
    >
      {children}
    </li>
  )
}

/**
 * A 36px readout row in the rail: sans graphite label left, mono value
 * right.
 * - `lane`: on the attribute rows' lanes instead, a row among them — the
 *   label in the 104px lane, the value where a field's text starts, 32px at
 *   least, a rule under. Read only: no editor, no hover, no pointer.
 */
export function RailRow({
  label,
  value,
  className,
  lane = false,
  tone,
}: {
  label: ReactNode
  value: ReactNode
  className?: string
  lane?: boolean | undefined
  /** Crimson on a `lane` row's value: past its threshold. */
  tone?: 'bad' | undefined
}) {
  if (lane)
    return (
      <div
        data-rail-readout
        className={cn(
          'flex min-w-0 items-start gap-x-2 border-b border-rule',
          className,
        )}
      >
        <div
          data-property-label
          className={cn(
            PROPERTY_LABEL_LANE,
            'flex items-start gap-2 text-label text-graphite',
          )}
        >
          {/* A lane readout is a time (last contact, next meeting). */}
          <Time aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{label}</span>
        </div>
        <div
          data-property-value
          className={cn(
            PROPERTY_VALUE_INSET,
            'flex min-h-8 min-w-0 flex-1 flex-col justify-center mono text-ui break-words',
            tone === 'bad' ? 'text-destructive' : 'text-foreground',
          )}
        >
          {value}
        </div>
      </div>
    )
  return (
    <div
      className={cn(
        'flex h-row items-center justify-between gap-3 border-t border-rule',
        className,
      )}
    >
      <span className="min-w-0 truncate text-label text-graphite">{label}</span>
      <span className="min-w-0 truncate mono text-ui font-medium">{value}</span>
    </div>
  )
}

/** A record's lone readout as a rail row; nothing when there is none. */
export function RailReadout({ readout }: { readout: ShownReadout | null }) {
  if (readout === null) return null
  return (
    <RailRow
      lane
      label={readout.label}
      value={readout.value}
      tone={readout.tone}
    />
  )
}

/** A 28px list row in the rail — a person, a deal, a space. */
export function RailItem({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex h-7 items-center gap-2.5 text-ui', className)}>
      {children}
    </div>
  )
}

/**
 * The composer row a details section ends on: `+ Add …` in graphite. A
 * plain button that spreads its props, so a dialog trigger can hand it its
 * own. In an empty section it is that section's `EmptyRow` instead.
 */
export function DetailsAddRow({
  children,
  className,
  ...props
}: ComponentProps<'button'>) {
  const empty = useContext(EmptySection)
  if (empty !== null) return <EmptyRow {...props} name={empty} />
  return (
    <button
      type="button"
      {...props}
      className={cn(
        'focus-ring flex h-row w-full min-w-0 items-center gap-2.5 border-t border-rule text-left text-ui text-graphite transition-colors hover:text-foreground',
        className,
      )}
    >
      <span className="w-3.5 shrink-0 text-center mono text-ui text-primary">
        +
      </span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  )
}

/**
 * The stage stepper: one 8px segment per live stage, pine up to and
 * including the current one, hairline outline after. Labels: first, the
 * current with its days and the stage's median (`Diligence 11d · med 9`),
 * last.
 */
export function StageStepper({
  stages,
  currentId,
  days,
  median,
}: {
  stages: Array<{ id: string; label: string }>
  currentId: string | null
  days?: number | null
  /** Median days deals spend in this stage, when there is one. */
  median?: number | null
}) {
  const idx = stages.findIndex((s) => s.id === currentId)
  const first = stages.at(0)
  const last = stages.at(-1)
  const current = idx >= 0 ? stages[idx] : null
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-[3px]" aria-hidden>
        {stages.map((s, i) => (
          <span
            key={s.id}
            className={cn(
              'h-2 flex-1',
              i <= idx ? 'bg-primary' : 'border border-hairline',
            )}
          />
        ))}
      </div>
      <div className="flex justify-between gap-3 mono text-field">
        <span className="text-graphite">{first?.label}</span>
        <span className="font-medium text-foreground">
          {current
            ? days === null || days === undefined
              ? current.label
              : median === null || median === undefined
                ? `${current.label} ${days}d`
                : `${current.label} ${days}d · med ${median}`
            : '—'}
        </span>
        <span className="text-graphite">
          {last && last !== first ? last.label : ''}
        </span>
      </div>
    </div>
  )
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/)
  const first = parts[0]?.charAt(0) ?? ''
  const last = parts.length > 1 ? (parts.at(-1)?.charAt(0) ?? '') : ''
  return (first + last).toUpperCase()
}

/** An initials mark: ink square with paper letters, or outlined for a
 *  person who is not on the team. Never a circle. */
export function InitialsMark({
  name,
  outline,
  size = 'sm',
  className,
}: {
  name: string
  outline?: boolean
  /** xs 16px (board cards), sm 22px (lists), lg 28px (record header). */
  size?: 'xs' | 'sm' | 'lg'
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center mono',
        size === 'xs'
          ? /* Optical sizing, not a type step: initials in a 16px square.
               The named steps start at 10px (field) and overflow it. */
            // eslint-disable-next-line instrument/vocabulary
            'size-4 text-[0.5rem] leading-[0.625rem]'
          : size === 'lg'
            ? 'size-7 text-label leading-4'
            : 'size-[1.375rem] text-field',
        outline
          ? 'border border-hairline bg-paper text-foreground'
          : 'bg-hairline text-paper',
        className,
      )}
    >
      {initialsOf(name)}
    </span>
  )
}

/**
 * A record's picture in place of its mark, cropped square at the mark's
 * size. `src` is only ever the blob store's URL for a stored picture, never
 * a remote address.
 */
export function PictureMark({
  src,
  size,
  className,
}: {
  src: string
  size: number
  className?: string
}) {
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      width={size}
      height={size}
      draggable={false}
      style={{ width: size, height: size }}
      className={cn(
        'shrink-0 rounded-none border border-hairline bg-paper object-cover',
        className,
      )}
    />
  )
}

/** The picture when the record has one, else its own mark. */
export function RecordMark({
  picture,
  size,
  fallback,
}: {
  picture: string | null | undefined
  size: number
  fallback: ReactNode
}) {
  return picture ? <PictureMark src={picture} size={size} /> : fallback
}

/**
 * The fallback record mark: a paper tile with a hairline edge and a 2px
 * pine checker inside — 1-bit, never under text (the Dither Rule).
 */
export function DitherMark({
  size = 28,
  className,
}: {
  size?: number
  className?: string
}) {
  const cells: Array<[number, number]> = []
  for (let y = 3; y < size - 4; y += 2) {
    for (let x = 3 + ((y / 2) % 2) * 2; x < size - 4; x += 4) {
      cells.push([x, y])
    }
  }
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn('shrink-0', className)}
    >
      <rect
        x="0.5"
        y="0.5"
        width={size - 1}
        height={size - 1}
        fill="var(--paper)"
        stroke="var(--hairline)"
      />
      <g fill="var(--primary)">
        {cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x} y={y} width="2" height="2" />
        ))}
      </g>
    </svg>
  )
}
