import { useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { Calendar, icon } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { NoteKindIcon } from '#/components/note-kind-icon'
import { useOpenNoteWindow } from '#/components/notes/note-window-nav'
import { Popover, PopoverAnchor, PopoverContent } from '#/components/ui/popover'
import { MENU_RULE } from '#/components/ui/more-menu'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import { recordPath } from '#/lib/record-path'
import type { EditableTask } from '#/lib/tasks/window'
import { formatWeekday } from '@spaces/core/format'
import { DaySheet } from './day-sheet'
import { useDeleteTask } from './delete-task'
import type { DeleteTaskSteps } from './delete-task'
import { useMoveTask } from './move-task'

/** What a task row's `···` reads off its task. */
export type MenuTask = Omit<EditableTask, 'entities'> & {
  readonly entities: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly kind: string
    readonly objectSlug: string | null
  }>
}

/** The task `Move to` opened on, and the trigger its day sheet hangs from. */
type Moving = { task: MenuTask; anchor: HTMLElement } | null

/**
 * A task row's `···`, wherever a task is a row: `Open <record>` for each
 * record it is about, then `Open write-up` for a task made from one · rule
 * · `Move to` with its day · `Copy link` · rule · `Delete…`. Returns the
 * entries for a row and what they open (the day sheet, the delete
 * confirm), which the caller mounts once.
 * - `deleteSteps` lets a list fade the row out around the delete.
 * - `openWriteUp` opens the note; the note window over this page unless a
 *   page that cannot hold it names another way.
 */
export function useTaskMenu({
  today,
  deleteSteps,
  openWriteUp,
}: {
  today: string
  deleteSteps?: ((task: MenuTask) => DeleteTaskSteps) | undefined
  openWriteUp?: ((noteId: string) => void) | undefined
}): {
  menuFor: (task: MenuTask) => Array<MoreMenuEntry>
  windows: ReactNode
} {
  const router = useRouter()
  const { deleteTask, deleteDialog } = useDeleteTask()
  const move = useMoveTask()
  const openNoteWindow = useOpenNoteWindow()
  const openNote = openWriteUp ?? openNoteWindow
  const [moving, setMoving] = useState<Moving>(null)

  function menuFor(t: MenuTask): Array<MoreMenuEntry> {
    const opens: Array<MoreMenuEntry> = t.entities.flatMap((e) => {
      const path = recordPath(e)
      return path === null
        ? []
        : [
            {
              label: `Open ${e.name}`,
              icon: <KindIcon of={e} />,
              onSelect: () => void router.navigate({ to: path }),
            },
          ]
    })
    const writeUp = t.writeUp ?? null
    if (writeUp !== null)
      opens.push({
        label: 'Open write-up',
        icon: <NoteKindIcon kind="note" />,
        onSelect: () => openNote(writeUp.id),
      })
    return [
      ...opens,
      MENU_RULE,
      {
        label: 'Move to',
        icon: <Calendar />,
        hint: `${t.dueDate === null ? 'No date' : formatWeekday(t.dueDate, today)} ›`,
        opens: true,
        onSelect: (anchor) => {
          if (anchor !== undefined) setMoving({ task: t, anchor })
        },
      },
      {
        label: 'Copy link',
        icon: <icon.copyLink />,
        copy: () => `${window.location.origin}/tasks?task=${t.id}`,
      },
      MENU_RULE,
      {
        label: 'Delete…',
        icon: <icon.delete />,
        destructive: true,
        opens: true,
        onSelect: () => void deleteTask(t, deleteSteps?.(t)),
      },
    ]
  }

  const windows = (
    <>
      <Popover
        open={moving !== null}
        onOpenChange={(open) => {
          if (!open) setMoving(null)
        }}
      >
        {moving === null ? null : (
          <PopoverAnchor virtualRef={{ current: moving.anchor }} />
        )}
        <PopoverContent align="end" className="w-60 p-0">
          {moving === null ? null : (
            <DaySheet
              today={today}
              due={moving.task.dueDate}
              onPick={(day) => {
                const { task } = moving
                setMoving(null)
                void move(task, day)
              }}
            />
          )}
        </PopoverContent>
      </Popover>
      {deleteDialog}
    </>
  )
  return { menuFor, windows }
}
