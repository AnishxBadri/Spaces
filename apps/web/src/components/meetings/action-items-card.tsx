import { formatDay } from '@spaces/core/format'
import { Button } from '#/components/ui/button'
import { DayLane, SmallTaskRow } from '#/components/tasks/task-rows'
import { useFinishTask } from '#/components/tasks/finish-task'
import {
  addActionItem,
  skipActionItem,
} from '#/components/tasks/action-item-decide'
import { useHeldView } from '#/lib/held-decisions'
import type { MeetingSuggestion, MeetingWriteUpTask } from '#/lib/server-fns'
import { closedLane, dueLane } from '#/lib/tasks/bands'
import { openTask } from '#/lib/tasks/window'
import { SheetCard } from './sheet-card'

/** A task the meeting proposed: a pine square, the item, its due day, Add task and Skip. */
function ActionItem({
  s,
  today,
  onDecided,
}: {
  s: MeetingSuggestion
  today: string
  onDecided: () => void
}) {
  return (
    <li
      data-action-item={s.id}
      className="flex h-ledger-row items-center gap-3.5 border-b border-rule px-(--inset) last:border-b-0"
    >
      {/* The task box's lane, so a proposal's words start under a task's. */}
      <span className="flex w-5.5 shrink-0 justify-center pr-0.5">
        <span aria-hidden className="size-2 bg-primary" />
      </span>
      <span className="min-w-0 flex-1 truncate text-body text-foreground">
        {s.summary}
      </span>
      <span className="shrink-0 mono text-micro text-graphite">
        {s.due === null ? null : formatDay(s.due, today)}
      </span>
      <Button
        variant="outline"
        size="sm"
        onClick={() => addActionItem(s, today, onDecided)}
      >
        Add task
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => skipActionItem(s, onDecided)}
      >
        Skip
      </Button>
    </li>
  )
}

/**
 * `Action items`: what a shared write-up proposed, and what became of it.
 * A pending item is decided here; one that became a task stays as the
 * small task row (ticked here, it is finished, and a finished one stays
 * with the ink box and the day it closed); a skipped one leaves. The head
 * names the write-up and its day at the right.
 */
export function ActionItemsCard({
  items,
  tasks,
  writeUp,
  today,
  onDecided,
  reload,
}: {
  items: ReadonlyArray<MeetingSuggestion>
  tasks: ReadonlyArray<MeetingWriteUpTask>
  /** `Ohm Grid — first call · Tue`; null when the reader may not read it. */
  writeUp: string | null
  today: string
  onDecided: () => void
  /** Reads the sheet again; a finished row holds pressed until it lands. */
  reload: () => Promise<unknown>
}) {
  const held = useHeldView()
  const finisher = useFinishTask({ reload })
  const pending = items.filter((s) => !held.ids.has(s.id))
  if (pending.length === 0 && tasks.length === 0) return null
  return (
    <SheetCard
      label="Action items"
      action={
        writeUp === null ? undefined : (
          <span className="truncate mono text-micro text-graphite">
            {writeUp}
          </span>
        )
      }
    >
      <ol className="[&>li:last-child]:border-b-0">
        {pending.map((s) => (
          <ActionItem key={s.id} s={s} today={today} onDecided={onDecided} />
        ))}
        {tasks.map((t) => {
          const done = t.doneAt !== null
          // The row is pressed until the re-read lands, then drawn done:
          // a task finished here stays in the card.
          const phase = finisher.phaseOf(t.id)
          return (
            <SmallTaskRow
              key={t.id}
              task={t}
              done={done}
              phase={phase === undefined ? undefined : 'pressed'}
              quietWhenDone
              onToggle={() => (done ? finisher.reopen(t) : finisher.finish(t))}
              onOpen={() => openTask(t)}
              menu={[]}
              who={t.who}
              records={false}
              end={
                <DayLane
                  day={
                    done
                      ? closedLane(t.doneAt, today)
                      : dueLane(t.dueDate, today)
                  }
                />
              }
            />
          )
        })}
      </ol>
    </SheetCard>
  )
}
