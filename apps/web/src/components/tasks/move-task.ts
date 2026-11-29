import { useRouter } from '@tanstack/react-router'
import { useCallback } from 'react'
import { toast } from 'sonner'
import { useClock } from '#/components/clock'
import { setTaskDue } from '#/lib/server-fns'
import { tasksChanged } from '#/lib/tasks/window'
import { dueLabel } from './day-sheet'

/**
 * Moving a task to another day, from `Move to` in its row's `···` or from
 * its row's day: the write, then `Moved to Mon 30 Nov` with `Undo`, which
 * puts the day it had back. A day it already has moves nothing.
 */
export function useMoveTask(): (
  task: { readonly id: string; readonly dueDate: string | null },
  day: string | null,
) => Promise<void> {
  const router = useRouter()
  const { today } = useClock()
  return useCallback(
    async (task, day) => {
      if (task.dueDate === day) return
      const write = async (to: string | null) => {
        await setTaskDue({ data: { id: task.id, dueDate: to } })
        tasksChanged({ kind: 'changed', id: task.id })
        void router.invalidate()
      }
      try {
        await write(day)
      } catch (err) {
        toast.error(
          err instanceof Error && err.message !== ''
            ? err.message
            : 'Could not move the task',
        )
        return
      }
      const before = task.dueDate
      toast(
        day === null ? 'Date removed' : `Moved to ${dueLabel(day, today)}`,
        {
          action: {
            label: 'Undo',
            onClick: () => {
              write(before).catch(() =>
                toast.error('Could not move it back', { sticky: true }),
              )
            },
          },
        },
      )
    },
    [router, today],
  )
}
