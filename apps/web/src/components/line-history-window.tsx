import { formatDay } from '@spaces/core/format'
import type { HistoryRow } from '@spaces/core/standing/history'
import { useClock } from '#/components/clock'
import { Twinkle } from '#/components/twinkle'
import { Button } from './ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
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
 * the head names what (`Criteria`) and whose (the space), the rows run
 * newest first and the foot is `Done`.
 * - A wording row: the text, who wrote it in sans (nobody for a carried-over
 *   one) and the days it stood in mono. The live one is first, in ink with
 *   `since`; the ones it replaced are graphite.
 * - A gap row reads `gapLabel` with its days: a stretch that held nothing.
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
      <DialogContent size="m" className="max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="min-w-0 truncate">
            {name}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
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

/** The rows, newest first, each on its rule. */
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
    <ol className="flex flex-col">
      {rows.map((row) =>
        row.kind === 'gap' ? (
          <li
            key={`gap-${row.from}`}
            data-history-row="gap"
            className="flex items-baseline gap-2 border-t border-rule py-2.5 first:border-t-0 first:pt-0"
          >
            <span className="text-ui text-graphite">{gapLabel}</span>
            <span className="mono text-micro text-graphite">
              {span(row.from, row.to)}
            </span>
          </li>
        ) : (
          <li
            key={row.id}
            data-history-row={row.to === null ? 'live' : 'ended'}
            {...(row.to === null ? { 'aria-current': 'true' as const } : {})}
            className="flex flex-col gap-1 border-t border-rule py-2.5 first:border-t-0 first:pt-0"
          >
            <p
              className={cn(
                'font-serif text-body whitespace-pre-wrap',
                row.to === null ? 'text-foreground' : 'text-graphite',
              )}
            >
              {row.text}
            </p>
            <div className="flex flex-wrap items-baseline gap-x-2">
              {row.author === null ? null : (
                <span className="text-ui text-graphite">{row.author}</span>
              )}
              <span className="mono text-micro text-graphite">
                {row.to === null
                  ? `since ${day(row.from)}`
                  : span(row.from, row.to)}
              </span>
            </div>
          </li>
        ),
      )}
    </ol>
  )
}
