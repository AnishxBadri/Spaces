import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { SHADOW_LEVEL, cellsFor } from '#/components/dither'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '#/components/ui/tooltip'
import { RULER_DAYS, rulerCells, rulerDaysFor } from '#/lib/tasks/ruler'
import type { RulerCell, RulerMark, RulerTone } from '#/lib/tasks/ruler'
import { cn } from '#/lib/utils'

/**
 * The ruler of days over Open's bands: `Overdue`, today in ink, a 30px cell
 * for each coming day with its number under a tick, then `Later` and
 * `No date`, one square for each task above its day. It draws the rows the
 * list shows, so a narrowed list draws fewer. As many days show as fit the
 * folder, up to five weeks, and `Later` takes the rest; below `md` there is
 * no ruler. A click on a cell with tasks scrolls the list to the first.
 */

/**
 * Which task the reader is pointing at in the list, held outside React's
 * render so a hover re-renders only the cells whose square it marks.
 */
export type RulerPointer = {
  /** A row says the pointer entered (`true`) or left it. */
  point: (id: string, on: boolean) => void
  subscribe: (listener: () => void) => () => void
  current: () => string | null
}

function createPointer(): RulerPointer {
  let pointed: string | null = null
  const listeners = new Set<() => void>()
  const set = (next: string | null) => {
    if (next === pointed) return
    pointed = next
    for (const l of listeners) l()
  }
  return {
    // A leave that lands after the next row's enter must not clear it.
    point: (id, on) => set(on ? id : pointed === id ? null : pointed),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    current: () => pointed,
  }
}

/** One pointer for a page's rows and its ruler, stable for the page's life. */
export function useRulerPointer(): RulerPointer {
  const [pointer] = useState(createPointer)
  return pointer
}

/** The 2px pine checker a pointed-at square casts, 3px down and right. */
const SHADOW_PATH = cellsFor(SHADOW_LEVEL)
  .map(([x, y]) => `M${String(x)} ${String(y)}h2v2h-2z`)
  .join('')

const FILL: Record<RulerTone, string> = {
  late: 'bg-destructive',
  today: 'bg-primary',
  ahead: 'bg-hairline',
}

/** Hollow: someone else's. On today's ink cell the edge is paper. */
const EDGE: Record<RulerTone, string> = {
  late: 'border border-destructive bg-paper',
  today: 'border border-paper',
  ahead: 'border border-hairline bg-paper',
}

const COUNT: Record<RulerTone, string> = {
  late: 'text-destructive',
  today: 'text-paper',
  ahead: 'text-foreground',
}

function Square({
  mark,
  tone,
  pointed,
}: {
  mark: RulerMark
  tone: RulerTone
  pointed: boolean
}) {
  return (
    <span className="relative size-2 shrink-0">
      {pointed ? (
        <svg
          aria-hidden
          data-ruler-pointed
          viewBox="0 0 8 8"
          shapeRendering="crispEdges"
          className="absolute top-0.75 left-0.75 size-2 fill-primary"
        >
          <path d={SHADOW_PATH} />
        </svg>
      ) : null}
      <span
        className={cn(
          'absolute inset-0',
          mark.hollow ? EDGE[tone] : FILL[tone],
        )}
      />
    </span>
  )
}

const WIDTH = {
  overdue: 'w-21',
  today: 'w-12',
  day: 'w-7.5',
  // The two end cells share whatever the days leave.
  later: 'min-w-18.5 flex-1 border-l border-rule',
  nodate: 'min-w-18.5 flex-1 border-l border-rule',
} as const

/** The word or number under the line. */
function Label({ cell }: { cell: RulerCell }) {
  if (cell.kind !== 'day')
    return (
      <span
        className={cn(
          'pt-2 mono text-field tracking-[0.08em] uppercase',
          cell.kind === 'overdue'
            ? 'text-destructive'
            : cell.kind === 'today'
              ? 'text-paper'
              : 'text-graphite',
        )}
      >
        {cell.label}
      </span>
    )
  return (
    <>
      <span
        className={cn(
          'w-px shrink-0',
          cell.monday ? 'h-2 bg-hairline' : 'h-1 bg-graphite',
        )}
      />
      <span
        className={cn(
          'mono text-field',
          !cell.monday && 'pt-1',
          cell.monday || cell.monthStart
            ? 'font-semibold text-foreground'
            : 'text-graphite',
          cell.monthStart && 'tracking-[0.08em]',
        )}
      >
        {cell.label}
      </span>
    </>
  )
}

function Cell({
  cell,
  pointer,
  onPick,
}: {
  cell: RulerCell
  pointer: RulerPointer
  onPick: (id: string) => void
}) {
  // Only the cell holding the pointed-at task re-renders on a hover.
  const pointed = useSyncExternalStore(
    pointer.subscribe,
    () => {
      const id = pointer.current()
      return id !== null && cell.ids.includes(id) ? id : null
    },
    () => null,
  )
  const first = cell.ids.at(0)
  const body = (
    <>
      <span className="flex h-6 items-end justify-center gap-0.5 pb-1.25">
        {cell.count === null ? (
          cell.marks.map((m) => (
            <Square
              key={m.ids.join()}
              mark={m}
              tone={cell.tone}
              pointed={pointed !== null && m.ids.includes(pointed)}
            />
          ))
        ) : (
          <span className="flex h-2 items-center gap-0.75">
            {cell.marks.map((m) => (
              <Square
                key="all"
                mark={m}
                tone={cell.tone}
                pointed={pointed !== null}
              />
            ))}
            <span
              className={cn(
                'mono text-field leading-none font-semibold',
                COUNT[cell.tone],
              )}
            >
              {cell.count}
            </span>
          </span>
        )}
      </span>
      <span className="h-px shrink-0 bg-hairline" />
      <span className="flex h-7 flex-col items-center">
        <Label cell={cell} />
      </span>
    </>
  )
  const frame = cn(
    'flex shrink-0 flex-col',
    WIDTH[cell.kind],
    cell.kind === 'today' ? 'bg-hairline' : cell.weekend && 'bg-bone',
  )
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {first === undefined ? (
          <div data-ruler-cell={cell.key} className={frame}>
            {body}
          </div>
        ) : (
          <button
            type="button"
            data-ruler-cell={cell.key}
            aria-label={cell.tip}
            onClick={() => onPick(first)}
            className={cn(frame, 'focus-ring-inset cursor-pointer')}
          >
            {body}
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent>{cell.tip}</TooltipContent>
    </Tooltip>
  )
}

/** Brings a task's row into the middle of the list and hands its box focus. */
function scrollToTask(id: string) {
  const row = document.querySelector<HTMLElement>(
    `[data-task-scroll] [data-task="${CSS.escape(id)}"]`,
  )
  if (row === null) return
  row.scrollIntoView({ block: 'center' })
  row
    .querySelector<HTMLElement>('[data-task-box]')
    ?.focus({ preventScroll: true })
}

export function TaskRuler({
  rows,
  today,
  readerId,
  pointer,
}: {
  /** The open tasks the list shows, in its order. */
  rows: ReadonlyArray<{
    readonly id: string
    readonly dueDate: string | null
    readonly assigneeId: string
  }>
  /** The reader's day, `YYYY-MM-DD`. */
  today: string
  /** The reader: their own tasks are solid, everyone else's hollow. */
  readerId: string
  pointer: RulerPointer
}) {
  const frame = useRef<HTMLDivElement>(null)
  const [days, setDays] = useState(RULER_DAYS)
  const shown = rows.length > 0
  // Measured before paint, so a narrow folder never shows the clipped days.
  useLayoutEffect(() => {
    const el = frame.current
    if (el === null) return
    const fit = () => setDays(rulerDaysFor(el.clientWidth))
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(el)
    return () => watch.disconnect()
  }, [shown])
  const cells = useMemo(
    () => rulerCells(rows, today, readerId, days),
    [rows, today, readerId, days],
  )
  if (!shown) return null
  return (
    <div
      ref={frame}
      data-task-ruler
      role="group"
      aria-label="Open tasks by day"
      className="hidden shrink-0 overflow-hidden border-b border-rule md:flex"
    >
      {cells.map((c) => (
        <Cell key={c.key} cell={c} pointer={pointer} onPick={scrollToTask} />
      ))}
    </div>
  )
}
