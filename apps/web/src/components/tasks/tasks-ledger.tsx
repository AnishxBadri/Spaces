import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { EmptyLine } from '#/components/empty-state'
import { CheckboxChecked } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { Band } from '#/components/ledger-section'
import { FoldBand } from '#/components/list/fold-band'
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
import type { TaskGroup } from '#/lib/tasks/filter'
import { assigneeGroups, recordGroups } from '#/lib/tasks/groups'
import type { TaskGroupBand } from '#/lib/tasks/groups'
import type { FinishPhase } from './finish-task'
import {
  DayLane,
  DueDayButton,
  LateLane,
  SmallTaskRow,
  TallTaskRow,
} from './task-rows'
import type { RowTask } from './task-rows'
import { FAILURE_LINES } from '#/lib/failures'

/**
 * The Tasks folder's body: the applied chips, then what holds still over
 * Open's rows (the ruler), then the rows scrolling under the bar, then the
 * foot holding the bottom (`8 tasks`, `3 of 12` while narrowed, and Done's
 * `Load 50 more`). Grouped by due day, Open is the urgency bands, with a
 * slot above the first that scrolls with them, and Done is the log of
 * closes; grouped otherwise, both are small rows under bands that fold, or
 * one run of them. Loading, a failed read and a tab that matches nothing
 * draw in the rows' place.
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
  group = 'due',
  state,
  narrowed = null,
  today,
  actions,
  head,
  fixed,
  top,
  onShowDone,
}: {
  tab: TasksTab
  /** How the rows are banded; due days unless named. */
  group?: TaskGroup | undefined
  state: TasksLedgerState
  /**
   * What the filters or the search leave of the tab's tasks, every page
   * counted; null while nothing narrows it, and the foot counts the rows.
   */
  narrowed?: { readonly shown: number; readonly total: number } | null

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
            line={FAILURE_LINES.tasks}
            onRetry={state.onRetry}
          />
        ) : state.rows.length === 0 ? (
          narrowed !== null ? (
            <EmptyLine icon={CheckboxChecked}>Nothing matches</EmptyLine>
          ) : tab === 'open' ? (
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
        ) : group !== 'due' ? (
          <GroupedRows
            // Each grouping folds its own bands.
            key={group}
            tab={tab}
            group={group}
            rows={state.rows}
            today={today}
            actions={actions}
          />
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
          : narrowed !== null
            ? { count: narrowed }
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

/**
 * Grouped by record or assignee, a band that folds per group, with its
 * count; grouped by nothing, one run of rows. Every row is the small one,
 * its end lane the day it falls due or closed. Under a record's band the
 * band names the record, so the row's own lane of records goes; under an
 * assignee's band the name does.
 */
function GroupedRows({
  tab,
  group,
  rows,
  today,
  actions: a,
}: {
  tab: TasksTab
  group: Exclude<TaskGroup, 'due'>
  rows: ReadonlyArray<ListedTask>
  today: string
  actions: TaskRowActions
}) {
  const base = useId()
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const row = (t: ListedTask, band: string) => (
    <SmallTaskRow
      key={`${band}:${t.id}`}
      task={t}
      done={tab === 'done'}
      phase={a.phaseOf(t.id)}
      onToggle={() => a.onToggle(t)}
      onOpen={() => a.onOpen(t)}
      menu={a.menuFor(t)}
      who={
        group === 'assignee' || t.assigneeId === a.readerId
          ? null
          : t.assigneeName
      }
      records={group !== 'record'}
      focused={t.id === a.focus}
      {...(tab === 'open'
        ? {
            wash: a.washes(t.id),
            onPoint: (on: boolean) => a.onPoint?.(t.id, on),
          }
        : {})}
      end={
        tab === 'open' ? (
          <DueDayButton
            task={t}
            label={dueLane(t.dueDate, today)}
            today={today}
            onMove={(day) => a.onMove(t, day)}
          />
        ) : (
          <DayLane day={closedLane(t.doneAt, today)} />
        )
      }
    />
  )
  if (group === 'none') return <ol>{rows.map((t) => row(t, 'all'))}</ol>
  const bands: Array<TaskGroupBand<ListedTask>> =
    group === 'record' ? recordGroups(rows) : assigneeGroups(rows, a.readerId)
  return bands.map((band, i) => {
    const open = !folded.has(band.key)
    const id = `${base}-${String(i)}`
    return (
      <section key={band.key} data-band-key={band.key} aria-label={band.label}>
        <FoldBand
          label={band.label}
          count={band.rows.length}
          {...(band.kind === null
            ? {}
            : { mark: <KindIcon of={{ kind: band.kind }} /> })}
          open={open}
          onOpenChange={(next) =>
            setFolded((s) => {
              const out = new Set(s)
              if (next) out.delete(band.key)
              else out.add(band.key)
              return out
            })
          }
          controls={id}
        />
        <ol id={id} hidden={!open}>
          {band.rows.map((t) => row(t, band.key))}
        </ol>
      </section>
    )
  })
}
