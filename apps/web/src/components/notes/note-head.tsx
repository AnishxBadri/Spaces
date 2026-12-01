import { Link } from '@tanstack/react-router'
import type { ReactNode, Ref } from 'react'
import { formatDay, formatFullDay, formatTime } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { ChevronLeft } from '#/components/icons'
import { ViaMark } from '#/components/open-in'
import { BAR_HEAD, BarHeadActions, PAGE_EDGE } from '#/components/page-header'
import { AskButton } from '#/components/ui/ask-control'
import { cn } from '#/lib/utils'
import type { getNote } from '#/lib/server-fns'

/** A note as its page loads it. */
export type NoteData = NonNullable<Awaited<ReturnType<typeof getNote>>>

export type NoteKind = NoteData['kind']

export type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'failed'

/** Edits inside this long of the write are the writing, not an edit. */
const EDIT_AFTER_MS = 60_000

/** The day and the time it was written: `13 Oct 14:02`. */
function dayAndTime(at: string, today: string): string {
  return `${formatDay(at, today)} ${formatTime(at)}`
}

/**
 * When the note was last edited, once an edit has landed past its first
 * minute; null while it reads as it was written.
 */
export function noteEditedAt(
  note: Pick<NoteData, 'createdAt' | 'updatedAt'>,
): string | null {
  return Date.parse(note.updatedAt) - Date.parse(note.createdAt) > EDIT_AFTER_MS
    ? note.updatedAt
    : null
}

/**
 * The byline under the title, shaped by the note's state:
 * - written here, `Anish Badri 13 Oct 14:02`;
 * - landed from a tool, `via Granola · Priya Raman · 13 Oct · Open in Granola ↗`;
 * - then `· edited 18 Oct` once it has been;
 * - replaced, the same line ending `→ <newer title> ›`.
 * Who may read it is the rail's, not the byline's.
 */
export function NoteByline({ note }: { note: NoteData }) {
  const { today } = useClock()
  const edited = noteEditedAt(note)
  const replaced = note.replacedBy
  return (
    <p
      data-note-byline={
        replaced !== null ? 'replaced' : note.via !== null ? 'via' : 'written'
      }
      className="min-w-0"
    >
      {note.via !== null ? (
        <ViaMark via={note.via} />
      ) : (
        <span className="text-ui text-foreground">{note.author}</span>
      )}{' '}
      <span className="ml-1 mono text-micro text-graphite">
        {note.via !== null
          ? `· ${formatDay(note.createdAt, today)}`
          : dayAndTime(note.createdAt, today)}
        {edited === null ? null : ` · edited ${formatDay(edited, today)}`}
        {note.openIn === null ? null : (
          <>
            {' · '}
            <a
              href={note.openIn.url}
              target="_blank"
              rel="noreferrer"
              className="focus-ring text-foreground hover:underline"
            >
              Open in {note.openIn.provider} ↗
            </a>
          </>
        )}
        {replaced === null ? null : (
          <>
            {' → '}
            <Link
              to="/notes/$noteId"
              params={{ noteId: replaced.id }}
              className="focus-ring text-foreground hover:underline"
            >
              {replaced.title} ›
            </Link>
          </>
        )}
      </span>
    </p>
  )
}

/**
 * `Saved`, `Saving…` or `Unsaved changes`, quiet; nothing before the first
 * edit. A failed save is `Not saved · Retry` in crimson, said at once.
 * - The failure is its own `alert` node beside the polite `status`, which
 *   stays mounted: some readers drop a live region whose role flips.
 */
export function SaveWord({
  state,
  onRetry,
}: {
  state: SaveState
  onRetry: () => void
}) {
  return (
    <span className="flex items-center">
      <span
        data-save-word
        className="mono text-micro text-graphite"
        role="status"
        aria-live="polite"
      >
        {state === 'saving'
          ? 'Saving…'
          : state === 'saved'
            ? 'Saved'
            : state === 'dirty'
              ? 'Unsaved changes'
              : ''}
      </span>
      {state === 'failed' ? (
        <span
          data-save-word="failed"
          role="alert"
          className="mono text-micro text-destructive"
        >
          Not saved ·{' '}
          <button
            type="button"
            onClick={onRetry}
            className="focus-ring underline underline-offset-2"
          >
            Retry
          </button>
        </span>
      ) : null}
    </span>
  )
}

/**
 * The title as the letterhead's name field: serif at 30, the text column's
 * width. A pasted newline is a space.
 */
export function NoteTitleField({
  value,
  onChange,
  ref,
}: {
  value: string
  onChange: (next: string) => void
  /** The field, for a caller that puts the caret in it. */
  ref?: Ref<HTMLInputElement> | undefined
}) {
  return (
    <input
      ref={ref}
      value={value}
      placeholder="Untitled"
      aria-label="Note title"
      onChange={(e) => onChange(e.target.value.replace(/\s*\n\s*/g, ' '))}
      className="block w-full min-w-0 bg-transparent letterhead-serif outline-none placeholder:text-graphite"
    />
  )
}

/**
 * The note page's one bar: `‹ Notes` at the left; at the right the save
 * word, Ask on this note as the icon-only cell, and the `···`.
 * - The record head's 48px bar, pinned while the page scrolls as one page
 *   under it. It never folds into a second bar: the letterhead scrolls away
 *   with the sheet, and this is what stays.
 */
export function NoteBar({
  saveState,
  onRetry,
  onAsk,
  menu,
}: {
  saveState: SaveState
  /** Runs the failed save again. */
  onRetry: () => void
  /** Opens Ask with this note attached. */
  onAsk: () => void
  menu: ReactNode
}) {
  return (
    <header data-note-bar className={cn(BAR_HEAD, PAGE_EDGE)}>
      <Link
        to="/notes"
        className="focus-ring flex items-center gap-1.5 text-ui text-foreground hover:underline"
      >
        <ChevronLeft aria-hidden className="size-4 text-graphite" />
        Notes
      </Link>
      <BarHeadActions>
        <span className="mr-1">
          <SaveWord state={saveState} onRetry={onRetry} />
        </span>
        <AskButton size="sm" label="Ask about this" onClick={onAsk} />
        {menu}
      </BarHeadActions>
    </header>
  )
}

/**
 * The sheet's letterhead: the stamp at the left and the date at the right
 * (a plain note has no stamp, and its date stands alone at the left), then
 * the title in serif and the byline. Nothing else: no word count, no
 * section count. A `lead` takes the stamp's place and the date follows it
 * on the left.
 */
export function NoteLetterhead({
  stamp,
  lead,
  day,
  title,
  byline,
  replaced = false,
}: {
  /** A memo's `MEMO ⌄`, the kind menu; null for a plain note. */
  stamp: ReactNode
  /** What leads the date instead of a stamp: a write-up's mark and word. */
  lead?: ReactNode
  /**
   * The day the line prints, as an ISO instant: when a note was written, or
   * the day of the meeting a write-up writes up, so the line and the leaf
   * in the margin name one day.
   */
  day: string
  title: ReactNode
  byline: ReactNode
  /** A note a newer version replaced: the title goes graphite. */
  replaced?: boolean
}) {
  const date = (
    <time
      dateTime={day}
      data-letterhead-date
      className="label-caps font-normal text-graphite"
    >
      {formatFullDay(day)}
    </time>
  )
  return (
    <div data-letterhead>
      <div className="flex h-5.5 items-center justify-between gap-3">
        {lead === undefined ? (
          <>
            {stamp}
            {date}
          </>
        ) : (
          <span className="flex min-w-0 items-center gap-2">
            {lead}
            {date}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5 pt-3.5">
        <h1 className={cn('min-w-0', replaced && 'text-graphite')}>{title}</h1>
        {byline}
      </div>
    </div>
  )
}
