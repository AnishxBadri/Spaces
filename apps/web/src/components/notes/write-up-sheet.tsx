import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { dayKey, formatDay, formatTime } from '@spaces/core/format'
import { FilingKindIcon } from '#/components/filing-name'
import type { FiledUnderRow } from '#/components/files/filed-under-block'
import { DateLeaf } from '#/components/meetings/date-leaf'
import { ProviderMark } from '#/components/provider-mark'
import type { Brand } from '#/components/provider-mark'
import {
  addActionItem,
  skipActionItem,
} from '#/components/tasks/action-item-decide'
import { Button } from '#/components/ui/button'
import { useHeldView } from '#/lib/held-decisions'
import { recordPath } from '#/lib/record-path'
import { cn } from '#/lib/utils'
import type { NoteWriteUp, PendingActionItem } from '#/lib/server-fns'
import { SheetLine } from './note-sheet'

/**
 * A meeting's write-up on its sheet: the meeting's date leaf in the head's
 * margin, `WRITE-UP` leading the letterhead's date, the `Meeting` and
 * `Filed under` rows under the title, and its pending action items after
 * the text. Each part takes what it draws, so the page and the window lay
 * out the same sheet.
 */

/** The meeting's day as a leaf, in the head's margin beside the letterhead. */
export function WriteUpLeaf({
  writeUp,
  today,
}: {
  writeUp: NoteWriteUp
  today: string
}) {
  return (
    <div className="flex justify-center pt-9">
      <DateLeaf day={dayKey(writeUp.meeting.startsAt)} today={today} />
    </div>
  )
}

/**
 * What leads the letterhead's date on a write-up: the recorder's logo when
 * a recorder wrote it, then `WRITE-UP ·`.
 */
export function WriteUpLead({ brand }: { brand: Brand | null }) {
  return (
    <>
      {brand === null ? null : <ProviderMark brand={brand} />}
      <span data-write-up-lead className="label-caps font-normal text-graphite">
        Write-up ·
      </span>
    </>
  )
}

/** A head row's label in the margin, level with the row's middle. */
function MarginLabel({ children }: { children: ReactNode }) {
  return (
    <span className="flex h-9 items-center justify-end pr-1.5 text-right text-micro text-graphite">
      {children}
    </span>
  )
}

/**
 * The rows under a write-up's title: `Meeting` (its time, its people and
 * `Open meeting ›`), then `Filed under` as chips. The sheet's closing rule
 * follows straight on.
 */
export function WriteUpHeadRows({
  writeUp,
  filings,
  onOpenMeeting,
}: {
  writeUp: NoteWriteUp
  filings: ReadonlyArray<FiledUnderRow>
  /** Opens the meeting the note writes up. */
  onOpenMeeting: (id: string) => void
}) {
  const { meeting } = writeUp
  const start = formatTime(meeting.startsAt)
  const time =
    meeting.endsAt === meeting.startsAt
      ? start
      : `${start}–${formatTime(meeting.endsAt)}`
  return (
    <>
      <div aria-hidden className="h-4.5" />
      <SheetLine margin={<MarginLabel>Meeting</MarginLabel>}>
        <div
          data-write-up-meeting={meeting.id}
          className="flex h-9 min-w-0 items-center gap-2 border-t border-rule"
        >
          <span className="shrink-0 mono text-micro text-foreground">
            {time}
          </span>
          <span className="min-w-0 flex-1 truncate text-ui text-foreground">
            {meeting.people.join(', ')}
          </span>
          <button
            type="button"
            onClick={() => onOpenMeeting(meeting.id)}
            className="focus-ring shrink-0 text-label text-graphite hover:text-foreground"
          >
            Open meeting ›
          </button>
        </div>
      </SheetLine>
      <SheetLine margin={<MarginLabel>Filed under</MarginLabel>}>
        <div
          data-write-up-filed
          className="flex min-h-9 flex-wrap items-center gap-1.5 border-t border-rule py-1.5"
        >
          {filings.length === 0 ? (
            <span className="text-label text-graphite">Unfiled</span>
          ) : (
            filings.map((f) => (
              <FilingChip key={`${f.target.kind}-${f.target.entityId}`} f={f} />
            ))
          )}
        </div>
      </SheetLine>
    </>
  )
}

/** One filing as a chip: its kind icon and its name, a link to its page. */
function FilingChip({ f }: { f: FiledUnderRow }) {
  const href = recordPath({
    kind: f.kind,
    id: f.target.entityId,
    objectSlug: f.object?.slug ?? null,
  })
  const chip =
    'flex h-5.5 max-w-full min-w-0 items-center gap-1 border border-rule bg-bone px-1.5 text-label text-foreground'
  const inner = (
    <>
      <FilingKindIcon option={f} className="shrink-0 text-graphite" />
      <span className="truncate">{f.name}</span>
    </>
  )
  return href === null ? (
    <span data-filing-chip={f.target.entityId} className={chip}>
      {inner}
    </span>
  ) : (
    <Link
      to={href}
      data-filing-chip={f.target.entityId}
      className={cn('focus-ring hover:border-hairline', chip)}
    >
      {inner}
    </Link>
  )
}

/**
 * After the text, each action item nobody has made a task of or skipped:
 * a pine square in the margin, the item, its day, `Add task` and `Skip`.
 * A decision is held as on the meeting and on Tasks, so its row leaves at
 * once here and everywhere else; with none pending there are no rows.
 */
export function WriteUpActionItems({
  items,
  today,
  onDecided,
}: {
  items: ReadonlyArray<PendingActionItem>
  today: string
  /** A decision landed: the caller reads the write-up again. */
  onDecided: () => void
}) {
  const held = useHeldView()
  const pending = items.filter((item) => !held.ids.has(item.id))
  if (pending.length === 0) return null
  return (
    <section data-write-up-items aria-label="Action items" className="pb-7">
      {pending.map((item) => (
        <SheetLine
          key={item.id}
          margin={
            <span className="flex h-7 items-center justify-end pr-1.5">
              <span aria-hidden className="size-2 bg-primary" />
            </span>
          }
        >
          <div
            data-action-item={item.id}
            className="flex h-7 min-w-0 items-center gap-2"
          >
            <span className="min-w-0 flex-1 truncate text-ui text-foreground">
              {item.title}
            </span>
            {item.due === null ? null : (
              <span className="shrink-0 mono text-micro text-graphite">
                {formatDay(item.due, today)}
              </span>
            )}
            <Button
              variant="outline"
              size="xs"
              onClick={() => addActionItem(item, today, onDecided)}
            >
              Add task
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => skipActionItem(item, onDecided)}
            >
              Skip
            </Button>
          </div>
        </SheetLine>
      ))}
    </section>
  )
}
