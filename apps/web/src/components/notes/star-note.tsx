import { useRouter } from '@tanstack/react-router'
import { useCallback, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { Star, StarFilled } from '../icons'
import { Button } from '../ui/button'
import { starNote } from '#/lib/server-fns'
import { cn } from '#/lib/utils'

/**
 * A note's star, from its row, its leaf or its menu: the page moves the
 * note at once (into the tray, or back to the dated list) and the write
 * runs behind it. A refused or failed write puts it back with the reason
 * as an error toast.
 */

/** The stars in flight, by note: when it was starred, or null for unstarred. */
let pending: ReadonlyMap<string, string | null> = new Map()
const listeners = new Set<() => void>()
const NONE: ReadonlyMap<string, string | null> = new Map()

function setPending(id: string, at: string | null | undefined) {
  const next = new Map(pending)
  if (at === undefined) next.delete(id)
  else next.set(id, at)
  pending = next
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The stars being written right now; the page reads a row's star from here first. */
export function usePendingStars(): ReadonlyMap<string, string | null> {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => NONE,
  )
}

/** Stars the note if it is not starred, else unstars it. */
export function useToggleStar(): (note: {
  readonly id: string
  readonly starredAt: string | null
}) => Promise<void> {
  const router = useRouter()
  return useCallback(
    async (note) => {
      const on = note.starredAt === null
      setPending(note.id, on ? new Date().toISOString() : null)
      try {
        await starNote({ data: { id: note.id, on } })
        // The row keeps its new place until the list has read it.
        await router.invalidate()
      } catch (err) {
        toast.error(
          err instanceof Error && err.message !== ''
            ? err.message
            : on
              ? 'Could not star this note'
              : 'Could not unstar this note',
        )
      } finally {
        setPending(note.id, undefined)
      }
    },
    [router],
  )
}

/**
 * A row's star, before its `···`: an outline while the row is hovered or
 * holds focus, the filled pine star at rest once the note is starred.
 */
export function NoteStarButton({
  title,
  starred,
  onToggle,
}: {
  /** The note's title, for the button's name. */
  title: string
  starred: boolean
  onToggle: () => void
}) {
  const Glyph = starred ? StarFilled : Star
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={`${starred ? 'Unstar' : 'Star'} ${title}`}
      aria-pressed={starred}
      data-note-star={starred ? 'on' : 'off'}
      onClick={onToggle}
      className={cn(
        'hover:bg-bone-deep',
        starred
          ? 'text-primary'
          : 'text-graphite row-reveal hover:text-foreground',
      )}
    >
      <Glyph aria-hidden className="size-4" />
    </Button>
  )
}
