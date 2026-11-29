import type { ReactNode } from 'react'
import { EmptyLine } from '#/components/empty-state'
import { CheckboxChecked } from '#/components/icons'
import { Band } from '#/components/ledger-section'
import { ListFoot } from '#/components/table/list-foot'
import type { ListFootPage } from '#/components/table/list-foot'
import { ListErrorRow, ListLoadingRow } from '#/components/table/list-states'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import {
  DONE_WINDOW,
  closedLane,
  doneBands,
  dueLane,
  isDueNow,
  lateLabel,
  openBands,
} from '#/lib/tasks/bands'
import type { TaskBand, TasksTab } from '#/lib/tasks/bands'
import type { FinishPhase } from './finish-task'
import {
  DayLane,
  DueDayButton,
  LateLane,
  SmallTaskRow,
  TallTaskRow,
} from './task-rows'
import type { RowTask } from './task-rows'

/**
 * The Tasks folder's body: the applied chips, then what holds still over
 * Open's rows (the ruler), then the rows scrolling under the bar, then the
 * foot holding the bottom (`8 tasks`, and Done's `Load 50 more`). Open is
 * the urgency bands, with a slot above the first that scrolls with them;
 * Done is the log of closes. Loading, a failed read and a tab that matches
 * nothing draw in the rows' place.
 */

/** A row as the list read hands it: a task, and when it closed. */
export type ListedTask = RowTask & { readonly doneAt: string | null }

/** What the page does with a row: the same set on Open and Done. */
export type TaskRowActions = {
  /** The reader: their own name is never printed on a row. */
  readerId: string
  /** The row a link landed on. */
  focus: string | null
  phaseOf: (id: string) => FinishPhase | undefined
  washes: (id: string) => boolean
  menuFor: (task: ListedTask) => Array<MoreMenuEntry>
  /** Finish an open task, reopen a done one. */
  onToggle: (task: ListedTask) => void
  /** The words: open the task's window. */
  onOpen: (task: ListedTask) => void
  /** A day picked from the row's day. */
  onMove: (task: ListedTask, day: string | null) => void
  /** The pointer entered or left an open row: the ruler marks its square. */
  onPoint?: ((id: string, on: boolean) => void) | undefined
}

export type TasksLedgerState =
  | { kind: 'loading' }
  | { kind: 'failed'; onRetry: () => void }
  | {
      kind: 'loaded'
      rows: ReadonlyArray<ListedTask>
      /** Done's next page; absent on Open, which reads whole. */
      page?: Omit<ListFootPage, 'step'> | undefined
    }

const tasksWord = (n: number) => `${String(n)} ${n === 1 ? 'task' : 'tasks'}`

export function TasksLedger({
  tab,
  state,
  today,
  actions,
  head,
  fixed,
  top,
  onShowDone,
}: {
  tab: TasksTab
  state: TasksLedgerState
  /** The reader's day, `YYYY-MM-DD`. */
  today: string
  actions: TaskRowActions
  /** Heads the pane: the applied chips. */
  head?: ReactNode
  /** Over Open's rows, held still while they scroll: the ruler. */
  fixed?: ReactNode
  /** Above Open's first band, scrolling with it: the `Action items` band. */
  top?: ReactNode
  onShowDone: () => void
}) {
  const loaded = state.kind === 'loaded' ? state : null
  return (
    <>
      {head}
      {tab === 'open' ? fixed : null}
      <div
        data-task-scroll
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        {tab === 'open' ? top : null}
        {state.kind === 'loading' ? (
          <ListLoadingRow plural="Tasks" />
        ) : state.kind === 'failed' ? (
          <ListErrorRow
            plural="Tasks"
            line="The database did not answer."
            onRetry={state.onRetry}
          />
        ) : state.rows.length === 0 ? (
          tab === 'open' ? (
            <EmptyLine
              icon={CheckboxChecked}
              action={
                <button
                  type="button"
                  onClick={onShowDone}
                  className="focus-ring rounded-md underline underline-offset-4"
                >
                  Show done
                </button>
              }
            >
              No open tasks
            </EmptyLine>
          ) : (
            <EmptyLine icon={CheckboxChecked}>No done tasks</EmptyLine>
          )
        ) : tab === 'open' ? (
          <OpenBands rows={state.rows} today={today} actions={actions} />
        ) : (
          <DoneLog rows={state.rows} today={today} actions={actions} />
        )}
      </div>
      <ListFoot
        folder
        {...(loaded === null || loaded.rows.length === 0
          ? {}
          : { words: tasksWord(loaded.rows.length) })}
        {...(loaded?.page === undefined
          ? {}
          : { page: { ...loaded.page, step: DONE_WINDOW } })}
      />
    </>
  )
}

/** A band's head: mono caps on bone, crimson for `Overdue`. */
function BandHead({ band }: { band: TaskBand<ListedTask> }) {
  return (
    <Band
      label={
        band.late ? (
          <span className="text-destructive">{band.label}</span>
        ) : (
          band.label
        )
      }
    />
  )
}

/** Open, on its urgency bands: due now written large, the rest filed small. */
export function OpenBands({
  rows,
  today,
  actions: a,
}: {
  rows: ReadonlyArray<ListedTask>
  today: string
  actions: TaskRowActions
}) {
  return openBands(rows, today).map((band) => (
    <section key={band.key} data-band-key={band.key} aria-label={band.label}>
      <BandHead band={band} />
      <ol>
        {band.rows.map((t) => {
          const common = {
            task: t,
            phase: a.phaseOf(t.id),
            onToggle: () => a.onToggle(t),
            onOpen: () => a.onOpen(t),
            menu: a.menuFor(t),
            who: t.assigneeId === a.readerId ? null : t.assigneeName,
            focused: t.id === a.focus,
            wash: a.washes(t.id),
            onPoint: (on: boolean) => a.onPoint?.(t.id, on),
          }
          return isDueNow(t.dueDate, today) ? (
            <TallTaskRow
              key={t.id}
              {...common}
              end={<LateLane label={lateLabel(t.dueDate, today)} />}
            />
          ) : (
            <SmallTaskRow
              key={t.id}
              {...common}
              end={
                <DueDayButton
                  task={t}
                  label={dueLane(t.dueDate, today)}
                  today={today}
                  onMove={(day) => a.onMove(t, day)}
                />
              }
            />
          )
        })}
      </ol>
    </section>
  ))
}

/** Done, as a log of when each task closed; the words are not struck. */
export function DoneLog({
  rows,
  today,
  actions: a,
}: {
  rows: ReadonlyArray<ListedTask>
  today: string
  actions: TaskRowActions
}) {
  return doneBands(rows, today).map((band) => (
    <section key={band.key} data-band-key={band.key} aria-label={band.label}>
      <BandHead band={band} />
      <ol>
        {band.rows.map((t) => (
          <SmallTaskRow
            key={t.id}
            task={t}
            done
            phase={a.phaseOf(t.id)}
            onToggle={() => a.onToggle(t)}
            onOpen={() => a.onOpen(t)}
            menu={a.menuFor(t)}
            who={t.assigneeId === a.readerId ? null : t.assigneeName}
            focused={t.id === a.focus}
            end={<DayLane day={closedLane(t.doneAt, today)} />}
          />
        ))}
      </ol>
    </section>
  ))
}
