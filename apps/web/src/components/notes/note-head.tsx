import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { formatDay, formatTime } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { ViaMark } from '#/components/open-in'
import { BAR_HEAD_TITLE } from '#/components/page-header'
import { RecordHeader } from '#/components/record/record-parts'
import { cn } from '#/lib/utils'
import type { getNote } from '#/lib/server-fns'

/** A note as its page loads it. */
export type NoteData = NonNullable<Awaited<ReturnType<typeof getNote>>>

export type NoteKind = NoteData['kind']

export type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'failed'

const STAMPS: Record<NoteKind, string> = {
  note: 'Note',
  memo: 'Memo',
}

/** The day and the time it was written: `13 Oct 14:02`. */
function dayAndTime(at: string, today: string): string {
  return `${formatDay(at, today)} ${formatTime(at)}`
}

/**
 * The one mono line on the title's line, shaped by the note's state:
 * - written here, `Anish · 13 Oct 14:02`;
 * - landed from a tool, `via Granola · Priya Raman · 13 Oct · Open in Granola ↗`;
 * - private, `■ Only you · 13 Oct 14:02`;
 * - replaced, the same line in graphite ending `→ <newer title> ›`.
 */
export function NoteMeta({ note }: { note: NoteData }) {
  const { today } = useClock()
  const replaced = note.replacedBy
  const who = replaced === null ? 'text-foreground' : undefined
  let lead: ReactNode
  if (note.via !== null) {
    lead = (
      <>
        <ViaMark via={note.via} />
        <span> · {formatDay(note.createdAt, today)}</span>
        {note.openIn === null ? null : (
          <>
            <span> · </span>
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
      </>
    )
  } else if (note.isPrivate) {
    lead = (
      <>
        <span aria-hidden className={who}>
          ■{' '}
        </span>
        <span className={who}>Only you</span>
        <span> · {dayAndTime(note.createdAt, today)}</span>
      </>
    )
  } else {
    lead = (
      <>
        <span className={who}>{note.author}</span>
        <span> · {dayAndTime(note.createdAt, today)}</span>
      </>
    )
  }
  return (
    <span
      data-note-meta={
        replaced !== null
          ? 'replaced'
          : note.via !== null
            ? 'via'
            : note.isPrivate
              ? 'private'
              : 'written'
      }
    >
      {lead}
      {replaced === null ? null : (
        <>
          <span> → </span>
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
 * The title as the head's name field: serif at the head's step, on the
 * head's one line, as wide as what is typed. A pasted newline is a space.
 */
export function NoteTitleField({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  return (
    <input
      value={value}
      placeholder="Untitled"
      aria-label="Note title"
      // `field-sizing: content` sizes it where the browser has it; `size` is
      // the character count for the ones that do not.
      size={Math.max(value.length, 'Untitled'.length)}
      onChange={(e) => onChange(e.target.value.replace(/\s*\n\s*/g, ' '))}
      className={cn(
        'block field-sizing-content max-w-full min-w-0 bg-transparent outline-none placeholder:text-graphite',
        BAR_HEAD_TITLE,
      )}
    />
  )
}

/**
 * The note's record head, one line: the title as its name field, the kind
 * stamp (and an outlined `PRIVATE` beside it), the meta line, and at the
 * right only the save word and the `···`. The sidebar is the way back, so there is no back
 * link.
 * - On the page's 24px edge like every head, so the title holds its place
 *   from the Notes list; the prose keeps its own margin inside the card.
 */
export function NoteHead({
  note,
  title,
  onTitleChange,
  saveState,
  onRetry,
  menu,
}: {
  note: NoteData
  title: string
  onTitleChange: (next: string) => void
  saveState: SaveState
  /** Runs the failed save again. */
  onRetry: () => void
  menu: ReactNode
}) {
  return (
    <RecordHeader
      stamp={{ kind: STAMPS[note.kind] }}
      stampAside={
        note.isPrivate ? (
          <span data-stamp="private" className="stamp stamp-outline">
            Private
          </span>
        ) : undefined
      }
      name={title || 'Untitled'}
      nameField={<NoteTitleField value={title} onChange={onTitleChange} />}
      archived={note.replacedBy !== null}
      meta={<NoteMeta note={note} />}
      actions={
        <span className="flex items-center gap-3">
          <SaveWord state={saveState} onRetry={onRetry} />
          {menu}
        </span>
      }
    />
  )
}
