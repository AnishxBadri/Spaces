import { useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { Band, EmptyRow } from './ledger-section'
import { listEntityTasks } from '#/lib/server-fns'
import { useClock } from '#/components/clock'
import { useFinishTask } from '#/components/tasks/finish-task'
import { useMoveTask } from '#/components/tasks/move-task'
import { useTaskMenu } from '#/components/tasks/task-menu'
import {
  DueDayButton,
  LateLane,
  SmallTaskRow,
} from '#/components/tasks/task-rows'
import { TaskComposerRow } from '#/components/tasks/task-window'
import { dueLane, lateLabel } from '#/lib/tasks/bands'
import { openNewTask, openTask, useTasksChanged } from '#/lib/tasks/window'

type EntityTasks = Awaited<ReturnType<typeof listEntityTasks>>

const NONE: EntityTasks = { rows: [], total: 0, readerId: '' }

/**
 * A record's open tasks, fetched where they are drawn so record routes don't
 * each grow a loader dependency. Null until the first answer; a failed read
 * draws as none open.
 */
function useEntityTasks(entityId: string) {
  const [read, setRead] = useState<EntityTasks | null>(null)

  const load = useCallback(async () => {
    try {
      setRead(await listEntityTasks({ data: { entityId } }))
    } catch {
      setRead(NONE)
    }
  }, [entityId])

  useEffect(() => {
    let alive = true
    listEntityTasks({ data: { entityId } })
      .then((t) => {
        if (alive) setRead(t)
      })
      .catch(() => {
        if (alive) setRead(NONE)
      })
    return () => {
      alive = false
    }
  }, [entityId])

  return { read, load }
}

/** The `/tasks` list narrowed to one record: an Overview band's way out. */
export function recordTasksHref(entityId: string): string {
  return `/tasks?about=${encodeURIComponent(entityId)}`
}

/**
 * An Overview's Tasks group, a record's or a space's: `TASKS … All tasks ›`
 * on a band, then everyone's open tasks about it in the Tasks page's small
 * row (the record itself left off each), five at most and then `n more ›`,
 * then `+ New task` with `T`. With nothing open it is the one `Tasks +` row.
 * Ticking a row finishes it with `Undo`; a task written anywhere reloads the
 * group.
 */
export function TasksBand({
  entityId,
  entityName,
  entityKind,
}: {
  entityId: string
  entityName: string
  entityKind: string
}) {
  const { read, load } = useEntityTasks(entityId)
  const { today } = useClock()
  const finisher = useFinishTask({ reload: load })
  const move = useMoveTask()
  const navigate = useNavigate()
  // Rows a confirmed delete is fading out, until the re-read drops them.
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set())
  const { menuFor, windows } = useTaskMenu({
    today,
    // A record opens the write-up over its Overview, where the row was; a
    // space holds no note window, so its rows go to the note's page.
    openWriteUp: (noteId) =>
      void (entityKind === 'space'
        ? navigate({ to: '/notes/$noteId', params: { noteId } })
        : navigate({
            to: '.',
            search: (prev) => ({
              ...prev,
              tab: 'overview' as const,
              modal: 'note' as const,
              id: noteId,
            }),
            resetScroll: false,
          })),
    deleteSteps: (t) => ({
      leave: () => {
        setDeleting((s) => new Set(s).add(t.id))
        return new Promise<void>((done) => window.setTimeout(done, 150))
      },
      settle: () =>
        void load().then(() =>
          setDeleting((s) => {
            const next = new Set(s)
            next.delete(t.id)
            return next
          }),
        ),
    }),
  })
  useTasksChanged(() => void load())

  if (read === null) return null
  if (read.rows.length === 0)
    return (
      <>
        <EmptyRow
          name="Tasks"
          onAdd={() =>
            openNewTask([{ id: entityId, name: entityName, kind: entityKind }])
          }
        />
        {windows}
      </>
    )

  // A plain link: `/tasks` reads `?about=` on its own and opens on Everyone.
  const all = recordTasksHref(entityId)
  const more = read.total - read.rows.length
  return (
    <section aria-label="Tasks" className="flex flex-col">
      <Band
        label="Tasks"
        link={
          <a href={all} className="focus-ring hover:text-foreground">
            All tasks ›
          </a>
        }
      />
      <ol>
        {read.rows.map((t) => {
          const late = lateLabel(t.dueDate, today)
          return (
            <SmallTaskRow
              key={t.id}
              task={t}
              phase={deleting.has(t.id) ? 'leaving' : finisher.phaseOf(t.id)}
              onToggle={() => finisher.finish(t)}
              onOpen={() => openTask(t)}
              menu={menuFor(t)}
              who={t.assigneeId === read.readerId ? null : t.assigneeName}
              omit={entityId}
              records="fit"
              end={
                late === null ? (
                  <DueDayButton
                    task={t}
                    label={dueLane(t.dueDate, today)}
                    today={today}
                    onMove={(day) => void move(t, day)}
                  />
                ) : (
                  <LateLane label={late} size="small" />
                )
              }
            />
          )
        })}
      </ol>
      {more > 0 ? (
        <a
          href={all}
          data-more-tasks
          className="focus-ring-inset flex h-ledger-row items-center gap-3.5 border-b border-rule px-(--inset) text-label text-graphite transition-colors duration-150 ease-out-quart hover:bg-row-hover hover:text-foreground"
        >
          {/* The box's lane, so the count starts under the tasks' words. */}
          <span aria-hidden className="w-5.5 shrink-0" />
          {`${String(more)} more ›`}
        </a>
      ) : null}
      <div className="border-b border-rule">
        <TaskComposerRow />
      </div>
      {windows}
    </section>
  )
}
