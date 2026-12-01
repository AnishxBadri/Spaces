import { Link } from '@tanstack/react-router'
import { useId } from 'react'
import type { ReactNode } from 'react'
import { useClock } from '../clock'
import { SHADOW_LEVEL, cellsFor } from '../dither'
import { Meeting, StarFilled } from '../icons'
import { ProviderMark } from '../provider-mark'
import { NoteMark, noteBrand } from './note-mark'
import { noteKeys } from './notes-row'
import { fileDay } from '#/lib/documents/files-ledger-view'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { filedLane, noteSheet } from '#/lib/notes/list-view'

/**
 * One note in the Notes tray: a small paper sheet in a 1px ink outline
 * that opens the note's page. The head leads on the kind's mark (the solid
 * `MEMO` stamp for a memo, the recorder's logo for a write-up), then the
 * day it was last edited and the pine star when the reader starred it; the
 * title and the note's own first lines in serif; a foot with where it is
 * filed and, only when it is not the reader's own shared note, who wrote it
 * or `Only you`.
 * - At rest no leaf casts a shadow. Under the pointer or holding keyboard
 *   focus it casts the pine dither shadow and shows its `···` (`menu`),
 *   which stands over the head, outside the leaf's link.
 * - `S` and `⌫` on the focused leaf star it and ask to delete it, as on a
 *   row.
 */
export function NoteLeaf({
  row,
  menu,
  onStarKey,
  onDeleteKey,
}: {
  row: NotesListRow
  /** The note's `···`, the same menu its row carries. */
  menu?: ReactNode
  onStarKey?: (() => void) | undefined
  onDeleteKey?: (() => void) | undefined
}) {
  const { now } = useClock()
  const dither = useId()
  const filed = filedLane(row.filed)
  const sheet = noteSheet(row)
  const brand = noteBrand(row.via)
  return (
    <li
      data-row
      data-note-leaf={row.id}
      onKeyDown={noteKeys('[data-leaf-link]', {
        onDelete: onDeleteKey,
        onStar: onStarKey,
      })}
      className="group relative h-53 min-w-0"
    >
      <svg
        aria-hidden
        data-leaf-shadow
        shapeRendering="crispEdges"
        // Stands 6px off the leaf, down and right, behind its paper.
        className="pointer-events-none absolute top-1.5 left-1.5 size-full opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 group-has-[[data-state=open]]:opacity-100"
      >
        <defs>
          <pattern
            id={dither}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
          >
            {cellsFor(SHADOW_LEVEL).map(([x, y]) => (
              <rect
                key={`${x}-${y}`}
                x={x}
                y={y}
                width="2"
                height="2"
                fill="var(--primary)"
              />
            ))}
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${dither})`} />
      </svg>
      <Link
        to="/notes/$noteId"
        params={{ noteId: row.id }}
        data-leaf-link
        className="focus-ring-inset relative flex h-full flex-col border border-hairline bg-paper"
      >
        <span className="flex h-9 shrink-0 items-center justify-between gap-2 px-4 pt-3">
          <span data-leaf-mark={sheet} className="flex items-center">
            {sheet === 'memo' ? (
              <span className="stamp">Memo</span>
            ) : sheet === 'write-up' ? (
              brand === null ? (
                <Meeting aria-hidden className="size-4 text-graphite" />
              ) : (
                <ProviderMark brand={brand} />
              )
            ) : (
              <NoteMark
                kind={row.kind}
                via={row.via}
                className="text-graphite"
              />
            )}
          </span>
          <span className="flex items-center gap-2">
            <time
              dateTime={row.updatedAt}
              className="mono text-micro whitespace-nowrap text-graphite"
            >
              {fileDay(row.updatedAt, now)}
            </time>
            {row.starredAt === null ? null : (
              <StarFilled
                data-leaf-star
                aria-label="Starred"
                className="size-3.5 shrink-0 text-primary"
              />
            )}
            {/* The `···` stands here while it shows, over the link. */}
            {menu === undefined ? null : (
              <span
                aria-hidden
                className="hidden size-6 group-focus-within:block group-hover:block group-has-[[data-state=open]]:block"
              />
            )}
          </span>
        </span>
        <span className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden px-4 pt-2.5">
          <span
            data-leaf-title
            className="line-clamp-2 shrink-0 headline-serif text-foreground"
          >
            {row.title}
          </span>
          {row.firstLine === '' ? null : (
            <span
              data-leaf-line
              className="font-serif text-ui leading-4.75 text-graphite"
            >
              {row.firstLine}
            </span>
          )}
        </span>
        <span className="flex h-row shrink-0 items-center justify-between gap-2 border-t border-rule px-4">
          <span data-leaf-filed className="flex min-w-0 items-baseline gap-1.5">
            {filed === null ? (
              <span className="text-label text-graphite">Unfiled</span>
            ) : (
              <>
                <span className="min-w-0 truncate text-label text-foreground">
                  {filed.name}
                </span>
                {filed.more > 0 ? (
                  <span className="shrink-0 mono text-micro text-graphite">
                    +{filed.more}
                  </span>
                ) : null}
              </>
            )}
          </span>
          {row.person === null ? null : (
            <span
              data-leaf-person
              className="shrink-0 truncate text-label text-graphite"
            >
              {row.person}
            </span>
          )}
        </span>
      </Link>
      {menu === undefined ? null : (
        <span className="absolute top-3 right-4 flex">{menu}</span>
      )}
    </li>
  )
}
