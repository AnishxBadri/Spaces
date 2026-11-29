import { Link } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { KindIcon } from '#/components/kind-icon'
import { MoreMenu } from '#/components/ui/more-menu'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import { recordPath } from '#/lib/record-path'
import { cn } from '#/lib/utils'
import { DayPopover } from './day-sheet'
import type { FinishPhase } from './finish-task'
import { TaskBox } from './task-box'
import type { TaskBoxLook } from './task-box'

/**
 * A task as a row, in two sizes. The tall row is a task that is overdue or
 * due today: the 20px box, the task in serif with its records under it, and
 * an end lane (`6d late`). The small row is every other: the 14px box, the
 * task in sans, a lane of its records, and an end lane (its day). Both take
 * what they print from their caller, so a record's section, Today, the Done
 * log and a write-up's list draw the same rows:
 * - `who` is the assignee's name to print before the end lane; a caller
 *   passes null for the reader's own task.
 * - `omit` leaves one record out of the lane: the record the list is on.
 * - `records={false}` drops the small row's lane altogether.
 * - The words open the task (`onOpen`); the box finishes or reopens it
 *   (`onToggle`); `menu` is the bare `···` on hover.
 */

/** What a row reads off a task. */
export type RowTask = {
  readonly id: string
  readonly content: string
  readonly dueDate: string | null
  readonly assigneeId: string
  readonly assigneeName: string
  readonly entities: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly kind: string
    readonly objectSlug: string | null
  }>
}

type RowProps = {
  task: RowTask
  /** The task is closed: the ink box, the words not struck. */
  done?: boolean | undefined
  /** Where the row is in leaving, from `useFinishTask`. */
  phase?: FinishPhase | undefined
  onToggle: () => void
  onOpen: () => void
  menu: ReadonlyArray<MoreMenuEntry>
  /** The assignee's name, or null when the task is the reader's. */
  who?: string | null | undefined
  /** The record the list is on, not printed again. */
  omit?: string | undefined
  /** The end lane: a late label, a day, the day it closed. */
  end?: ReactNode
  /** A link lands here: the row scrolls into view and its box takes focus. */
  focused?: boolean | undefined
  /** Made while the list was up: it lands on the bone wash. */
  wash?: boolean | undefined
  /** The pointer entered (`true`) or left the row: Tasks marks it on its ruler. */
  onPoint?: ((on: boolean) => void) | undefined
}

/** The box's look for a row's state: pressing a done box shows it open. */
function lookOf(done: boolean, phase: FinishPhase | undefined): TaskBoxLook {
  if (phase === undefined) return done ? 'done' : 'rest'
  if (done) return 'rest'
  return 'pressed'
}

/** Scrolls a focused row's box into view a frame late, after a dialog hands focus back. */
function useFocusBox(focused: boolean | undefined) {
  const box = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (focused !== true) return
    const frame = requestAnimationFrame(() => {
      const el = box.current
      if (!el) return
      el.scrollIntoView({ block: 'center' })
      el.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [focused])
  return box
}

const ROW =
  'flex items-center gap-3.5 border-b border-rule px-(--inset) transition-opacity duration-150 ease-out-quart hover:bg-row-hover'

/** One record a task is about: its kind icon and its name, in graphite. */
function RecordMark({ entity: e }: { entity: RowTask['entities'][number] }) {
  const path = recordPath(e)
  const name = <span className="truncate">{e.name}</span>
  const mark = <KindIcon of={e} />
  return path === null ? (
    <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-label text-graphite">
      {mark}
      {name}
    </span>
  ) : (
    <Link
      to={path}
      className="focus-ring flex min-w-0 shrink-0 items-center gap-1.5 text-label text-graphite hover:text-foreground"
    >
      {mark}
      {name}
    </Link>
  )
}

function Records({ task, omit }: { task: RowTask; omit?: string | undefined }) {
  return task.entities
    .filter((e) => e.id !== omit)
    .map((e) => <RecordMark key={e.id} entity={e} />)
}

/** The words, a button that opens the task; struck while it leaves. */
function Words({
  task,
  struck,
  quiet = false,
  onOpen,
  className,
}: {
  task: RowTask
  struck: boolean
  /** In graphite, not struck: a finished task kept where it was made. */
  quiet?: boolean | undefined
  onOpen: () => void
  className: string
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        'focus-ring min-w-0 truncate text-left hover:underline',
        className,
        struck
          ? 'text-graphite line-through'
          : quiet
            ? 'text-graphite'
            : 'text-foreground',
      )}
    >
      {task.content}
    </button>
  )
}

/** The assignee's lane, 120px of sans ink, printed only when it is not the reader. */
function Who({ who }: { who: string | null | undefined }) {
  if (who === null || who === undefined) return null
  return (
    <span className="hidden w-30 shrink-0 truncate text-ui text-foreground md:block">
      {who}
    </span>
  )
}

/** A task due now: 60px, the raised 20px box, the words in serif over its records. */
export function TallTaskRow(props: RowProps) {
  const { task, done = false, phase, menu, who, omit, end, wash } = props
  const box = useFocusBox(props.focused)
  return (
    <li
      data-row
      data-task-row="tall"
      data-task={task.id}
      onPointerEnter={() => props.onPoint?.(true)}
      onPointerLeave={() => props.onPoint?.(false)}
      className={cn(
        ROW,
        'h-15',
        wash === true && 'row-wash',
        phase === 'leaving' && 'pointer-events-none opacity-0',
      )}
    >
      <span className="flex w-5.5 shrink-0">
        <TaskBox
          ref={box}
          size={20}
          look={lookOf(done, phase)}
          onPress={props.onToggle}
          aria-label={done ? 'Reopen task' : 'Finish task'}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Words
          task={task}
          struck={!done && phase !== undefined}
          onOpen={props.onOpen}
          className="font-serif text-head"
        />
        {/* Clipped, so a second record never runs under the end lane. */}
        <span className="flex min-w-0 items-center gap-3.5 overflow-hidden">
          <Records task={task} omit={omit} />
        </span>
      </span>
      <Who who={who} />
      {/* On a phone the lane is as wide as its words, which leaves the task the room. */}
      <span className="flex shrink-0 justify-end md:w-24">{end}</span>
      <MoreMenu variant="row" label={task.content} items={menu} />
    </li>
  )
}

/**
 * A host ledger's hold on a small row: a lane drawn before the box, and the
 * attributes its keyboard model puts on each of its rows (focus, keys, data).
 */
export type RowFrame = {
  lead: ReactNode
  li: Omit<ComponentProps<'li'>, 'children'> &
    Partial<Record<`data-${string}`, string>>
}

/** Every other task: 40px, the 14px box, the words in sans, a lane of records, the end lane. */
export function SmallTaskRow(
  props: RowProps & {
    /**
     * Off where the list's own place says what the task is about. `fit`
     * is for a narrow list with no column to hold: the lane is as wide as
     * its records and absent with none, so the words keep the room.
     */
    records?: boolean | 'fit' | undefined
    /** Set where the row sits in a ledger of other kinds: Today's Needs you. */
    frame?: RowFrame | undefined
    /** A done task's words in graphite: a write-up's list keeps it there. */
    quietWhenDone?: boolean | undefined
  },
) {
  const { task, done = false, phase, menu, who, omit, end, wash, frame } = props
  const box = useFocusBox(props.focused)
  return (
    <li
      {...frame?.li}
      data-row
      data-task-row="small"
      data-task={task.id}
      onPointerEnter={() => props.onPoint?.(true)}
      onPointerLeave={() => props.onPoint?.(false)}
      className={cn(
        ROW,
        'h-ledger-row',
        frame?.li.className,
        wash === true && 'row-wash',
        phase === 'leaving' && 'pointer-events-none opacity-0',
      )}
    >
      {frame?.lead}
      <span className="flex w-5.5 shrink-0 justify-center pr-0.5">
        <TaskBox
          ref={box}
          size={14}
          look={lookOf(done, phase)}
          onPress={props.onToggle}
          aria-label={done ? 'Reopen task' : 'Finish task'}
        />
      </span>
      <Words
        task={task}
        struck={!done && phase !== undefined}
        quiet={done && props.quietWhenDone === true}
        onOpen={props.onOpen}
        className="flex-1 text-body"
      />
      {props.records === false ||
      (props.records === 'fit' &&
        task.entities.every((e) => e.id === omit)) ? null : (
        <span
          className={cn(
            'hidden shrink-0 items-center gap-3.5 overflow-hidden md:flex',
            props.records === 'fit' ? 'max-w-60' : 'w-80',
          )}
        >
          <Records task={task} omit={omit} />
        </span>
      )}
      <Who who={who} />
      <span className="flex w-24 shrink-0 justify-end">{end}</span>
      <MoreMenu variant="row" label={task.content} items={menu} />
    </li>
  )
}

/** `6d late`, crimson mono: the end lane of a task past its day. */
export function LateLane({
  label,
  size = 'tall',
}: {
  label: string | null
  /** The small row's lane is a step smaller, as its day is. */
  size?: 'tall' | 'small' | undefined
}) {
  if (label === null) return null
  return (
    <span
      className={cn(
        'mono font-medium whitespace-nowrap text-destructive',
        size === 'tall' ? 'text-label' : 'text-micro',
      )}
    >
      {label}
    </span>
  )
}

/** A plain mono day for an end lane: the day a task closed, or a day not to be moved here. */
export function DayLane({ day }: { day: string }) {
  return (
    <span className="mono text-micro whitespace-nowrap text-graphite">
      {day}
    </span>
  )
}

/**
 * A small row's day, which opens the day sheet in place: choosing a day
 * moves the task. Blank with no day; `Move to` in the `···` still moves it.
 */
export function DueDayButton({
  task,
  label,
  today,
  onMove,
}: {
  task: RowTask
  /** The day as the lane prints it: `Sat 28 Nov`, `17 Dec`. */
  label: string
  today: string
  onMove: (day: string | null) => void
}) {
  if (task.dueDate === null) return null
  return (
    <DayPopover
      today={today}
      due={task.dueDate}
      align="end"
      onPick={onMove}
      trigger={
        <button
          type="button"
          aria-label={`Move ${task.content}, due ${label}`}
          className="focus-ring -mr-2 flex h-6.5 items-center rounded-md border border-transparent px-2 mono text-micro whitespace-nowrap text-graphite hover:border-hairline hover:bg-paper hover:text-foreground data-[state=open]:border-hairline data-[state=open]:bg-paper data-[state=open]:text-foreground"
        >
          {label}
        </button>
      }
    />
  )
}
