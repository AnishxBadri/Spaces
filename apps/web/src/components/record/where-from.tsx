import { useEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { formatDay } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '#/components/ui/popover'
import type { WhereFrom } from '#/lib/server-fns'

/** "Apollo · 4 Oct · was 42 on 12 Jul" — the popover in one line. */
export function whereFromWords(from: WhereFrom, today: string): string {
  const dayOf = (iso: string) => formatDay(iso, today)
  return [
    from.source,
    dayOf(from.at),
    ...from.earlier.map(
      (e) => `was ${e.value}${e.at === null ? '' : ` on ${dayOf(e.at)}`}`,
    ),
  ].join(' · ')
}

/** How long the popover waits for the pointer to cross from trigger to sheet. */
const CROSS_MS = 120

/**
 * A where-from popover on any trigger: it opens on hover or focus and stays
 * open while the pointer or focus is on the trigger or inside the sheet, so
 * a verb in the sheet can be reached. Dithered, as every popover is.
 */
export function WhereFromPopover({
  trigger,
  children,
}: {
  /** One element taking the trigger's props, as `asChild` needs. */
  trigger: ReactElement
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  const show = () => {
    cancel()
    setOpen(true)
  }
  const hide = () => {
    cancel()
    timer.current = setTimeout(() => setOpen(false), CROSS_MS)
  }
  useEffect(() => cancel, [])
  // Focus moving into the sheet keeps it; anywhere else lets it go.
  const blur = (e: { relatedTarget: EventTarget | null }) => {
    const to = e.relatedTarget
    if (to instanceof Node && sheet.current?.contains(to)) return
    hide()
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        asChild
        onPointerEnter={show}
        onPointerLeave={hide}
        onFocus={show}
        onBlur={blur}
      >
        {trigger}
      </PopoverTrigger>
      <PopoverContent
        ref={sheet}
        align="start"
        className="flex w-64 flex-col p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onPointerEnter={show}
        onPointerLeave={hide}
        onFocus={show}
        onBlur={blur}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The square after a value or a row that someone other than a person wrote:
 * it opens the where-from popover. Given `from`, the popover is a filled
 * value's source, its day and, for a changing figure, its earlier values;
 * given `words` and `children`, the caller's sheet, `words` naming it to a
 * screen reader.
 */
export function WhereFromMark(
  props: {
    /** The attribute's or the row's name, for the trigger's accessible name. */
    label: string
  } & (
    | { from: WhereFrom; words?: never; children?: never }
    | { from?: never; words: string; children: ReactNode }
  ),
) {
  const { today } = useClock()
  const words =
    props.from === undefined ? props.words : whereFromWords(props.from, today)
  return (
    <WhereFromPopover
      trigger={
        <button
          type="button"
          aria-label={`${props.label}: ${words}`}
          data-where-from
          className="focus-ring flex size-4 shrink-0 items-center justify-center"
        >
          <span aria-hidden className="size-2 border border-graphite" />
        </button>
      }
    >
      {props.from === undefined ? (
        props.children
      ) : (
        <FilledFrom from={props.from} today={today} />
      )}
    </WhereFromPopover>
  )
}

/** A filled value's sheet: the source and its day, then the earlier figures. */
function FilledFrom({ from, today }: { from: WhereFrom; today: string }) {
  const dayOf = (iso: string) => formatDay(iso, today)
  return (
    <>
      <WhereFromHead
        lead={
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center bg-foreground mono text-micro text-paper"
          >
            {from.source.slice(0, 1).toUpperCase()}
          </span>
        }
        day={dayOf(from.at)}
      >
        Filled by {from.source}
      </WhereFromHead>
      {from.earlier.length === 0 ? null : (
        <ol className="flex flex-col gap-1 px-3 py-2.5">
          {from.earlier.map((e, i) => (
            <li key={i} className="mono text-micro text-graphite">
              was {e.value}
              {e.at === null ? '' : ` on ${dayOf(e.at)}`}
            </li>
          ))}
        </ol>
      )}
    </>
  )
}

/** A where-from sheet's 36px head: who wrote it, after their mark, and the day. */
export function WhereFromHead({
  lead,
  day,
  children,
}: {
  /** The writer's 16px mark; none for a person. */
  lead?: ReactNode
  day: string
  children: ReactNode
}) {
  return (
    <div className="flex h-9 items-center gap-2 border-b border-rule px-3">
      {lead}
      <span className="min-w-0 flex-1 truncate text-ui text-foreground">
        {children}
      </span>
      <span className="shrink-0 mono text-micro text-graphite">{day}</span>
    </div>
  )
}
