import { formatDay } from '@spaces/core/format'
import type { HistoryRow } from '@spaces/core/standing/history'
import { useClock } from '#/components/clock'
import { Twinkle } from '#/components/twinkle'
import { Button } from './ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog'
import { cn } from '#/lib/utils'

/** What the window has to show: the rows once read, or why it has none. */
export type HistoryLoad =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'open'; rows: ReadonlyArray<HistoryRow> }

/**
 * What something the fund has said once has said over time, for reading:
 * the head is one title, what and whose (`Criteria · Energy`), the rows run
 * newest first, edge to edge between the head and the foot, and the foot is
 * `Done`.
 * - A wording row: the text in serif, then who wrote it in sans (nobody for
 *   a carried-over one) and the days it stood in mono at the right. The live
 *   one is first, its text and days in ink with `since`; the ones it
 *   replaced are graphite.
 * - A gap row reads `gapLabel`, then who cleared it and its days: a stretch
 *   that held nothing.
 */
export function LineHistoryWindow({
  open,
  onOpenChange,
  title,
  name,
  gapLabel,
  load,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** Whose history: the space's or the term's name. */
  name: string
  /** The gap row's words: `No criteria`. */
  gapLabel: string
  load: HistoryLoad
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="m"
        className="max-h-[85vh]"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>{`${title} · ${name}`}</DialogTitle>
        </DialogHeader>
        {/* Open, the rows bleed to the sheet's edges and close the head's
            and foot's gaps, so the list sits right between their rules. */}
        <div
          className={cn(
            'min-h-0 flex-1 overflow-y-auto',
            load.state === 'open' && 'window-bleed -my-4',
          )}
        >
          {load.state === 'open' ? (
            <HistoryRows rows={load.rows} gapLabel={gapLabel} />
          ) : load.state === 'failed' ? (
            <p role="alert" className="text-ui text-destructive">
              {load.message}
            </p>
          ) : (
            <div className="flex items-center gap-3 text-ui text-graphite">
              <Twinkle size={14} />
              Loading…
            </div>
          )}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The rows, newest first, a rule between each. */
export function HistoryRows({
  rows,
  gapLabel,
}: {
  rows: ReadonlyArray<HistoryRow>
  gapLabel: string
}) {
  const { today } = useClock()
  const day = (iso: string) => formatDay(iso, today)
  /** `4 Sep – 12 Nov`, or the one day when both ends fall on it. */
  const span = (from: string, to: string) =>
    day(from) === day(to) ? day(from) : `${day(from)} – ${day(to)}`
  return (
    <ol className="flex flex-col py-1">
      {rows.map((row) =>
        row.kind === 'gap' ? (
          <li
            key={`gap-${row.from}`}
            data-history-row="gap"
            className="flex flex-col gap-1 border-b border-rule px-(--inset) py-3 last:border-b-0"
          >
            <p className="text-ui text-graphite">{gapLabel}</p>
            <RowFoot
              author={row.author}
              days={span(row.from, row.to)}
              live={false}
            />
          </li>
        ) : (
          <li
            key={row.id}
            data-history-row={row.to === null ? 'live' : 'ended'}
            {...(row.to === null ? { 'aria-current': 'true' as const } : {})}
            className="flex flex-col gap-1 border-b border-rule px-(--inset) py-3 last:border-b-0"
          >
            <p
              className={cn(
                'font-serif text-title whitespace-pre-wrap',
                row.to === null ? 'text-foreground' : 'text-graphite',
              )}
            >
              {row.text}
            </p>
            <RowFoot
              author={row.author}
              days={
                row.to === null
                  ? `since ${day(row.from)}`
                  : span(row.from, row.to)
              }
              live={row.to === null}
            />
          </li>
        ),
      )}
    </ol>
  )
}

/** A row's second line: who on the left, if anyone, and the days right. */
function RowFoot({
  author,
  days,
  live,
}: {
  author: string | null
  days: string
  live: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      {author === null ? null : (
        <span className="min-w-0 truncate text-label text-graphite">
          {author}
        </span>
      )}
      <span
        className={cn(
          'ml-auto shrink-0 mono text-micro',
          live ? 'text-foreground' : 'text-graphite',
        )}
      >
        {days}
      </span>
    </div>
  )
}
