import { useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { Calendar, icon } from '#/components/icons'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '#/components/ui/popover'
import { daysBetween, formatWeekday, weekdayOf } from '@spaces/core/format'
import { parseDue } from '@spaces/core/tasks/parse-due'
import { cn } from '#/lib/utils'

/**
 * A task's day as the window's field and a toast read it: `Today`,
 * `Tomorrow`, else `Sat 28 Nov`.
 */
export function dueLabel(due: string, today: string): string {
  if (due === today) return 'Today'
  if (daysBetween(today, due) === 1) return 'Tomorrow'
  return formatWeekday(due, today)
}

/**
 * Picking a task's day: a typed day that parses deterministically, three
 * near days each with its day in mono, `No date`, and the native calendar
 * under a rule. The task window's due field, a row's `Move to` and a row's
 * day all draw this one sheet. `onPick` answers a `YYYY-MM-DD` day or null.
 */
export function DaySheet({
  today,
  due,
  onPick,
}: {
  today: string
  /** The day the task has now, the calendar's starting point. */
  due: string | null
  onPick: (day: string | null) => void
}) {
  const [text, setText] = useState('')
  const parsed = text.trim() === '' ? null : parseDue(text, today)
  const calendar = useRef<HTMLInputElement>(null)
  const tomorrow = parseDue('tomorrow', today)
  const nextWeek = parseDue('next week', today)

  return (
    <div data-day-sheet className="flex flex-col">
      <form
        className="flex h-9 items-center gap-2 border-b border-rule px-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (parsed !== null) onPick(parsed)
        }}
      >
        <input
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Next Tuesday, in 3 months…"
          aria-label="Due date"
          className="h-full min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-graphite"
        />
        {text.trim() === '' ? null : (
          <span
            aria-live="polite"
            className={cn(
              'shrink-0 mono text-micro',
              parsed === null ? 'text-destructive' : 'text-graphite',
            )}
          >
            {parsed === null ? 'Not a date' : formatWeekday(parsed, today)}
          </span>
        )}
      </form>
      <DayRow
        mark={<Calendar />}
        label="Today"
        day={weekdayOf(today)}
        onClick={() => onPick(today)}
      />
      {tomorrow === null ? null : (
        <DayRow
          mark={<Calendar />}
          label="Tomorrow"
          day={weekdayOf(tomorrow)}
          onClick={() => onPick(tomorrow)}
        />
      )}
      {nextWeek === null ? null : (
        <DayRow
          mark={<Calendar />}
          label="Next week"
          day={formatWeekday(nextWeek, today)}
          onClick={() => onPick(nextWeek)}
        />
      )}
      <DayRow
        mark={<icon.close />}
        label="No date"
        onClick={() => onPick(null)}
      />
      <div aria-hidden className="h-px bg-rule" />
      <DayRow
        mark={<Calendar />}
        label="Pick a day…"
        onClick={() => {
          const el = calendar.current
          if (el === null) return
          // The platform's own calendar; where it cannot be summoned the
          // field takes focus and the keyboard enters the day.
          try {
            el.showPicker()
          } catch {
            el.focus()
          }
        }}
      />
      <input
        ref={calendar}
        type="date"
        tabIndex={-1}
        aria-label="Pick a day"
        value={due ?? ''}
        onChange={(e) => onPick(e.target.value === '' ? null : e.target.value)}
        className="sr-only"
      />
    </div>
  )
}

function DayRow({
  mark,
  label,
  day,
  onClick,
}: {
  mark: ReactNode
  label: string
  day?: string | undefined
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="focus-ring-inset flex h-8 w-full shrink-0 items-center gap-2.5 px-3 text-left text-ui hover:bg-bone focus-visible:bg-bone"
    >
      <span aria-hidden className="flex shrink-0">
        {mark}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {day === undefined ? null : (
        <span className="shrink-0 mono text-micro text-graphite">{day}</span>
      )}
    </button>
  )
}

/**
 * The day sheet as a popover on a trigger of the caller's: the window's due
 * field, a row's day. The trigger must forward its props (Radix `asChild`).
 */
export function DayPopover({
  trigger,
  today,
  due,
  onPick,
  align = 'start',
  focusAfterPick,
}: {
  trigger: ReactElement
  today: string
  due: string | null
  onPick: (day: string | null) => void
  align?: 'start' | 'end' | undefined
  /**
   * Takes focus when the sheet closes on a pick; omitted, focus returns to
   * the trigger. A close by `Esc` or a click outside always returns it.
   */
  focusAfterPick?: (() => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const picked = useRef(false)
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) picked.current = false
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        className="w-60 p-0"
        onCloseAutoFocus={(e) => {
          if (!picked.current || focusAfterPick === undefined) return
          picked.current = false
          e.preventDefault()
          focusAfterPick()
        }}
      >
        <DaySheet
          today={today}
          due={due}
          onPick={(day) => {
            picked.current = true
            setOpen(false)
            onPick(day)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
