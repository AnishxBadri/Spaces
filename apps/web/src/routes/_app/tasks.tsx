import { createFileRoute, useRouteContext } from '@tanstack/react-router'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useClock } from '#/components/clock'
import { EmptyState } from '#/components/empty-state'
import { FilterChips } from '#/components/list/filter-chips'
import { NewButton } from '#/components/new-button'
import { ListPage, PageBody, PageHeader } from '#/components/page-header'
import { useFinishTask } from '#/components/tasks/finish-task'
import { useMoveTask } from '#/components/tasks/move-task'
import { useTaskMenu } from '#/components/tasks/task-menu'
import { TaskRuler, useRulerPointer } from '#/components/tasks/task-ruler'
import { TasksLedger } from '#/components/tasks/tasks-ledger'
import type {
  TaskRowActions,
  TasksLedgerState,
} from '#/components/tasks/tasks-ledger'
import { TasksTabBar } from '#/components/tasks/tasks-tab-bar'
import { FolderBody } from '#/components/ui/tabs'
import { useBornRows } from '#/lib/born-rows'
import { keepWhose, useStoredWhose } from '#/lib/list/whose'
import type { Whose } from '#/lib/list/whose'
import { tasksSearch } from '#/lib/route-search'
import { listTasks } from '#/lib/server-fns'
import {
  NO_TASK_FILTERS,
  tasksAddressOf,
  tasksFiltersOf,
} from '#/lib/tasks/address'
import type { TasksFilters } from '#/lib/tasks/address'
import type { TasksTab } from '#/lib/tasks/bands'
import {
  openNewTask,
  openTask,
  useTaskSubject,
  useTasksChanged,
} from '#/lib/tasks/window'
import { cn } from '#/lib/utils'

/**
 * Tasks: what is due written large, the rest filed small, in a fixed pane.
 * - The tab (`done`), `Mine · Everyone` (`whose`) and the record the list is
 *   about (`about`) are the URL's, so Back restores them. `Mine` until the
 *   reader picks, remembered per browser; narrowed to a record the list
 *   starts on `Everyone`. A one-member workspace has no control.
 * - `?task=` is the row a link lands on, focused. The read puts it on its
 *   tab, and widens to `Everyone` for the visit when `Mine` would hide it.
 *   The first interaction spends it.
 * - A workspace with no task at all is the first run: the drawing and
 *   `New task`, no tabs.
 */
export const Route = createFileRoute('/_app/tasks')({
  validateSearch: tasksSearch,
  component: TasksPage,
})

const TASKS_QUERY = 'tasks'

/** Where the reader's last `Mine · Everyone` here is kept. */
const WHOSE_KEY = 'spaces.tasks.whose'

type TaskPage = Awaited<ReturnType<typeof listTasks>>

function TasksPage() {
  const search = Route.useSearch()
  const go = Route.useNavigate()
  const queries = useQueryClient()
  const me = useRouteContext({ from: '/_app' }).session.user
  const { today } = useClock()
  const { stored, ready } = useStoredWhose(WHOSE_KEY)
  const { about: aboutId, record: recordId } = search
  const filters = useMemo(
    () => tasksFiltersOf({ about: aboutId, record: recordId }),
    [aboutId, recordId],
  )
  const tab: TasksTab = search.tab ?? 'open'
  // Narrowed to a record, the list is everyone's tasks about it.
  const whose: Whose =
    search.whose ?? (filters.about !== null ? 'everyone' : (stored ?? 'mine'))
  const focus = search.task ?? null

  const query = useInfiniteQuery({
    queryKey: [TASKS_QUERY, tab, whose, filters, focus],
    enabled: ready,
    // Annotated: inference otherwise narrows `pageParam` to the literal
    // type of `initialPageParam` and refuses the cursor a later page carries.
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      listTasks({
        data: {
          tab,
          whose,
          ...(filters.about === null ? {} : { about: filters.about }),
          ...(pageParam === null
            ? focus === null
              ? {}
              : { focus }
            : { cursor: pageParam }),
        },
      }),
    initialPageParam: null,
    getNextPageParam: (last: TaskPage) => last.nextCursor,
    // A change of whose or focus keeps the rows up while it reads again; a
    // change of tab does not, since the other tab draws different rows.
    placeholderData: (prev) =>
      prev?.pages.at(0)?.tab === tab ? prev : undefined,
  })
  const first = query.data?.pages.at(0)
  // The bar's count and control hold while another tab reads, so the bar
  // never shifts under the reader's pointer.
  const [bar, setBar] = useState<{ team: boolean; openCount: number } | null>(
    null,
  )
  if (
    first !== undefined &&
    (bar?.team !== first.team || bar.openCount !== first.openCount)
  )
    setBar({ team: first.team, openCount: first.openCount })

  // A focused task the read put on another tab, or outside `Mine`: the
  // address follows it for this visit, unremembered.
  useEffect(() => {
    if (first === undefined || focus === null || first.focus !== focus) return
    if (first.tab === tab && !first.widened) return
    void go({
      search: (prev) => ({
        ...prev,
        tab: first.tab === 'done' ? 'done' : undefined,
        ...(first.widened ? { whose: 'everyone' } : {}),
      }),
      replace: true,
      resetScroll: false,
    })
  }, [first, focus, tab, go])

  // One re-read for every write: a second call while one is in flight
  // joins it rather than starting over, so its promise means the new rows.
  const reread = useCallback(
    () =>
      queries.invalidateQueries(
        { queryKey: [TASKS_QUERY] },
        { cancelRefetch: false },
      ),
    [queries],
  )

  /**
   * The first interaction spends the focus: the param leaves the history
   * entry (replace, not push), so back and forward never re-focus a row the
   * reader has moved past.
   */
  const clearFocus = useCallback(() => {
    if (focus === null) return
    void go({
      search: (prev) => ({ ...prev, task: undefined }),
      replace: true,
      resetScroll: false,
    })
  }, [focus, go])

  const { washes, bear } = useBornRows()
  const finisher = useFinishTask({ reload: reread })
  const move = useMoveTask()
  const pointer = useRulerPointer()
  // Rows a confirmed delete is fading out, until the re-read drops them.
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set())
  const { menuFor, windows } = useTaskMenu({
    today,
    deleteSteps: (t) => ({
      leave: () => {
        clearFocus()
        setDeleting((s) => new Set(s).add(t.id))
        return new Promise<void>((done) => window.setTimeout(done, 150))
      },
      settle: () =>
        void reread().then(() =>
          setDeleting((s) => {
            const next = new Set(s)
            next.delete(t.id)
            return next
          }),
        ),
    }),
  })

  const scope = first?.about ?? null
  // A narrowed list is about its record: a new task made here starts on it.
  useTaskSubject(scope)
  // A task made anywhere while this page is up lands washed, on Open.
  useTasksChanged((change) => {
    void reread()
    if (change.kind !== 'created') return
    clearFocus()
    bear(change.id)
    if (tab !== 'open')
      void go({
        search: (prev) => ({ ...prev, tab: undefined }),
        resetScroll: false,
      })
  })

  const shownTab = first?.tab ?? tab
  const rows = useMemo(() => {
    const seen = new Set<string>()
    // The focused row a first page appends can come round again on a later one.
    return (query.data?.pages ?? [])
      .flatMap((p) => p.rows)
      .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
  }, [query.data])

  const state: TasksLedgerState =
    first !== undefined
      ? {
          kind: 'loaded',
          rows,
          ...(shownTab === 'done'
            ? {
                page: {
                  hasMore: query.hasNextPage,
                  loading: query.isFetchingNextPage,
                  onLoadMore: () =>
                    void query.fetchNextPage().then((r) => {
                      if (r.isFetchNextPageError)
                        toast.error('Could not load more tasks')
                    }),
                },
              }
            : {}),
        }
      : query.isError
        ? { kind: 'failed', onRetry: () => void query.refetch() }
        : { kind: 'loading' }

  const actions: TaskRowActions = {
    readerId: me.id,
    focus,
    phaseOf: (id) => (deleting.has(id) ? 'leaving' : finisher.phaseOf(id)),
    washes,
    menuFor,
    onToggle: (t) => {
      clearFocus()
      if (t.doneAt === null) finisher.finish(t)
      else finisher.reopen(t)
    },
    onOpen: (t) => {
      clearFocus()
      openTask(t)
    },
    onMove: (t, day) => {
      clearFocus()
      void move(t, day)
    },
    onPoint: pointer.point,
  }

  const filterBy = (next: TasksFilters) =>
    void go({
      search: (prev) => ({ ...prev, ...tasksAddressOf(next), task: undefined }),
      resetScroll: false,
    })
  const switchTab = (next: TasksTab) =>
    void go({
      search: (prev) => ({
        ...prev,
        tab: next === 'open' ? undefined : next,
        task: undefined,
      }),
      resetScroll: false,
    })

  // The first run: nothing anywhere, not merely nothing here.
  const firstRun = first !== undefined && !first.any && scope === null
  return (
    <ListPage>
      <PageHeader
        index
        title="Tasks"
        action={
          firstRun ? undefined : (
            <NewButton noun="task" shortcut="T" onClick={() => openNewTask()} />
          )
        }
      />
      {firstRun ? null : (
        <TasksTabBar
          tab={shownTab}
          openCount={bar?.openCount ?? null}
          onTabChange={switchTab}
          whose={bar === null || !bar.team ? null : whose}
          onWhoseChange={(w) => {
            keepWhose(WHOSE_KEY, w)
            void go({
              search: (prev) => ({ ...prev, whose: w, task: undefined }),
              replace: true,
              resetScroll: false,
            })
          }}
        />
      )}
      <PageBody className={cn('min-h-0', !firstRun && 'pt-0')}>
        <FolderBody
          label="Tasks"
          className={cn(
            'min-h-0 flex-1',
            firstRun && 'border-t border-hairline',
          )}
        >
          {firstRun ? (
            <EmptyState
              kind="tasks"
              title="No tasks yet"
              action={
                <NewButton
                  noun="task"
                  shortcut="T"
                  onClick={() => openNewTask()}
                />
              }
            />
          ) : (
            <TasksLedger
              tab={shownTab}
              state={state}
              today={today}
              actions={actions}
              onShowDone={() => switchTab('done')}
              fixed={
                <TaskRuler
                  rows={rows}
                  today={today}
                  readerId={me.id}
                  pointer={pointer}
                />
              }
              head={
                <FilterChips
                  filters={
                    filters.about === null
                      ? []
                      : [
                          {
                            key: 'about',
                            label: `About ${scope?.name ?? '…'}`,
                            onRemove: () =>
                              filterBy({ ...filters, about: null }),
                          },
                        ]
                  }
                  onClear={() => filterBy(NO_TASK_FILTERS)}
                />
              }
            />
          )}
        </FolderBody>
      </PageBody>
      {windows}
    </ListPage>
  )
}
