import { useRouter } from '@tanstack/react-router'
import { useCallback } from 'react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { DitherNoun } from '#/components/dither-noun'
import { useConfirm } from '#/components/ui/confirm-dialog'
import { deleteTaskRows, deletedToast } from '#/lib/tasks/delete-confirm'
import type { DeletableTask } from '#/lib/tasks/delete-confirm'
import { deleteTask as deleteTaskFn } from '#/lib/server-fns'
import { tasksChanged } from '#/lib/tasks/window'

/** The tasks noun, cropped to the confirm's 120×98 panel, in crimson. */
const DRAWING = (
  <DitherNoun
    kind="tasks"
    tone="destructive"
    crop={{ x: 24, y: 14, width: 120, height: 98 }}
  />
)

/** What a list does around the write: fade the row out, then settle it. */
export type DeleteTaskSteps = {
  /** Runs once confirmed, before the write: a row leaving. */
  leave?: (() => Promise<void>) | undefined
  /** Runs after the write, whether or not it landed. */
  settle?: (() => void) | undefined
}

/**
 * `Delete…` on a task, from any `···` that offers it: always the drawn
 * confirm (Cancel holds focus), then the delete and `Deleted <words>…`.
 * A failed delete says so in an error toast.
 */
export function useDeleteTask(): {
  /** Asks, then deletes; false when the reader kept it or it failed. */
  deleteTask: (task: DeletableTask, steps?: DeleteTaskSteps) => Promise<boolean>
  deleteDialog: ReactNode
} {
  const router = useRouter()
  const { confirm, confirmDialog } = useConfirm()
  const deleteTask = useCallback(
    async (task: DeletableTask, steps?: DeleteTaskSteps) => {
      const sure = await confirm({
        title: 'Delete this task?',
        subject: { name: task.content },
        rows: deleteTaskRows(task),
        note: "Can't be undone",
        action: 'Delete task',
        drawing: DRAWING,
      })
      if (!sure) return false
      await steps?.leave?.()
      try {
        await deleteTaskFn({ data: { id: task.id } })
        tasksChanged({ kind: 'changed', id: task.id })
        await router.invalidate()
        toast(deletedToast(task.content))
        return true
      } catch (err) {
        toast.error(
          err instanceof Error && err.message !== ''
            ? err.message
            : 'Could not delete the task',
        )
        return false
      } finally {
        steps?.settle?.()
      }
    },
    [confirm, router],
  )
  return { deleteTask, deleteDialog: confirmDialog }
}
