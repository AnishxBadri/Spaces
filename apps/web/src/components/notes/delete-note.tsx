import { useRouter } from '@tanstack/react-router'
import { useCallback, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { DitherNoun } from '../dither-noun'
import { useConfirm } from '../ui/confirm-dialog'
import { deleteNoteWords } from '#/lib/notes/delete-confirm'
import { deleteNote, previewNoteDeletion } from '#/lib/server-fns'

/**
 * `Delete…` on a note, from its row's `···`, the row's `⌫` or the note
 * page's `···`: one drawn confirm, then the row leaves at once and the
 * delete runs behind it. A refused or failed delete brings the row back
 * with the reason as an error toast.
 * - The confirm lists the records the note mentions, which no row carries,
 *   so it reads them (and whether the delete would be refused) as it opens.
 *   A refusal (the mandate's note) is said in the window instead.
 */

/** The notes whose delete is in flight: the list leaves them out. */
let deleting: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()
const NONE: ReadonlySet<string> = new Set()

function setDeleting(id: string, on: boolean) {
  const next = new Set(deleting)
  if (on) next.add(id)
  else next.delete(id)
  deleting = next
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The ids being deleted right now; a list hides these rows. */
export function useDeletingNotes(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => deleting,
    () => NONE,
  )
}

/** The notes noun, cropped to the confirm's panel, in crimson. */
const DRAWING = (
  <DitherNoun
    kind="notes"
    tone="destructive"
    crop={{ x: 32, y: 8, width: 104, height: 112 }}
  />
)

export function useDeleteNote(): {
  /**
   * Asks, then deletes; false when the reader kept it or it was refused.
   * `onGone` runs the moment they confirm, before the delete is sent: the
   * note page leaves there, so its loader never reads a note that is gone.
   */
  deleteNote: (
    note: { readonly id: string },
    onGone?: () => Promise<unknown>,
  ) => Promise<boolean>
  deleteDialog: ReactNode
} {
  const router = useRouter()
  const { confirm, confirmDialog } = useConfirm()
  const remove = useCallback(
    async (note: { readonly id: string }, onGone?: () => Promise<unknown>) => {
      let title: string
      try {
        const impact = await previewNoteDeletion({ data: { id: note.id } })
        const words = deleteNoteWords(impact)
        title = words.name
        if (impact.blockedReason !== null) {
          // A notice, not a question: the server has already said it would
          // refuse, and why.
          await confirm({
            title: `“${words.name}” stays`,
            body: impact.blockedReason,
            kind: 'primary',
            keep: 'Close',
          })
          return false
        }
        const sure = await confirm({
          title: 'Delete this note?',
          subject: {
            name: words.name,
            ...(words.facts === null ? {} : { facts: words.facts }),
          },
          rows: words.rows,
          note: words.note,
          action: 'Delete note',
          drawing: DRAWING,
        })
        if (!sure) return false
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not delete')
        return false
      }
      setDeleting(note.id, true)
      try {
        await onGone?.()
        await deleteNote({ data: { id: note.id } })
        // The row stays hidden until the list has read it gone.
        await router.invalidate()
        toast(`Deleted ${title}`)
        return true
      } catch (err) {
        toast.error(
          err instanceof Error && err.message !== ''
            ? err.message
            : 'Could not delete this note',
        )
        return false
      } finally {
        setDeleting(note.id, false)
      }
    },
    [confirm, router],
  )
  return { deleteNote: remove, deleteDialog: confirmDialog }
}
