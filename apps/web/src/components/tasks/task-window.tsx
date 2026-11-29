import { useRouteContext, useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { toast } from 'sonner'
import {
  Calendar,
  CheckboxChecked,
  Checkmark,
  icon,
  Link,
  User,
} from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { PickPopover } from '#/components/record/details-add'
import { InitialsMark } from '#/components/record/record-parts'
import { Button } from '#/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '#/components/ui/dialog'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '#/components/ui/popover'
import { Switch } from '#/components/ui/switch'
import { useClock } from '#/components/clock'
import {
  createTask,
  editTask,
  listLikelyTaskRecords,
  listUsers,
  searchEntities,
} from '#/lib/server-fns'
import { TASK_RECORD_KINDS } from '#/lib/tasks/kinds'
import {
  closeTaskWindow,
  openNewTask,
  pageTaskSubject,
  tasksChanged,
  useTaskWindow,
} from '#/lib/tasks/window'
import type { TaskRecord, TaskWindowState } from '#/lib/tasks/window'
import { cn } from '#/lib/utils'
import { DayPopover, dueLabel } from './day-sheet'

type Member = { id: string; name: string }

/**
 * The one task window, for a new task and for one that exists. The app
 * shell mounts it once; every door opens it through `openNewTask` or
 * `openTask`. 640px: one borderless serif line, the records it is about as
 * chips under it, and the due day, the assignee and `About` in the foot.
 * - New ends on `Create more`, Cancel and `Create task`. With `Create more`
 *   on, a save clears the words and keeps the day, assignee and records.
 * - Edit reads `Task` and ends on Cancel and Save; it changes every field.
 */
export function TaskWindow() {
  const state = useTaskWindow()
  // The switch outlives a close, as a reader who works in runs expects.
  const [createMore, setCreateMore] = useState(false)
  return (
    <Dialog
      open={state.mode !== 'closed'}
      onOpenChange={(open) => {
        if (!open) closeTaskWindow()
      }}
    >
      {/* A size exception: one line of words and a foot of three fields
          and three controls want 640px, wider than a form, narrower than
          a reading window. */}
      <DialogContent
        size="m"
        data-task-window
        aria-describedby={undefined}
        className="top-[20%] translate-y-0 sm:max-w-160"
      >
        {state.mode === 'closed' ? null : (
          <TaskForm
            key={state.opened}
            state={state}
            createMore={createMore}
            onCreateMore={setCreateMore}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function TaskForm({
  state,
  createMore,
  onCreateMore,
}: {
  state: Exclude<TaskWindowState, { mode: 'closed' }>
  createMore: boolean
  onCreateMore: (on: boolean) => void
}) {
  const router = useRouter()
  const { today } = useClock()
  const me = useRouteContext({ from: '/_app' }).session.user
  const editing = state.mode === 'edit' ? state.task : null
  const [content, setContent] = useState(editing?.content ?? '')
  const [due, setDue] = useState<string | null>(editing?.dueDate ?? null)
  const [assignee, setAssignee] = useState<Member>(
    editing === null
      ? { id: me.id, name: me.name }
      : {
          id: editing.assigneeId,
          name: editing.assigneeName ?? '',
        },
  )
  const [records, setRecords] = useState<ReadonlyArray<TaskRecord>>(
    editing?.entities ?? (state.mode === 'new' ? state.records : []),
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const words = useRef<HTMLInputElement>(null)
  const members = useMembers()
  // A sheet that closes on a pick hands focus back to the words, so `↵`
  // saves rather than reopening the sheet.
  const toWords = useCallback(() => words.current?.focus(), [])

  async function save() {
    const text = content.trim()
    if (text === '') {
      setError('Say what the task is.')
      words.current?.focus()
      return
    }
    setPending(true)
    setError(null)
    const entityIds = records.map((r) => r.id)
    try {
      if (editing !== null) {
        await editTask({
          data: {
            id: editing.id,
            content: text,
            dueDate: due,
            assigneeId: assignee.id,
            entityIds,
          },
        })
        tasksChanged({ kind: 'changed', id: editing.id })
        closeTaskWindow()
      } else {
        const created = await createTask({
          data: {
            content: text,
            dueDate: due,
            assigneeId: assignee.id,
            entityIds,
          },
        })
        // A task dated ahead joins no list the reader is on, so the toast
        // says where it went.
        toast(
          due !== null && due > today
            ? `Task created · ${dueLabel(due, today)}`
            : 'Task created',
        )
        tasksChanged({ kind: 'created', id: created.id })
        if (createMore) {
          setContent('')
          words.current?.focus()
        } else closeTaskWindow()
      }
      void router.invalidate()
    } catch (err) {
      setError(
        err instanceof Error && err.message !== ''
          ? err.message
          : editing === null
            ? 'Could not create the task.'
            : 'Could not save the task.',
      )
    } finally {
      setPending(false)
    }
  }

  // The assignee's name comes from the member list once it loads.
  const named =
    members?.find((m) => m.id === assignee.id)?.name ?? assignee.name
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <DialogHeader className="items-center">
        <CheckboxChecked
          aria-hidden
          className="size-5 shrink-0 text-foreground"
        />
        <DialogTitle>{editing === null ? 'New task' : 'Task'}</DialogTitle>
      </DialogHeader>
      <div className="flex min-h-10 flex-col gap-3 py-1">
        {/* The words are the window's one field: no box, the caret is
            the focus. */}
        <input
          ref={words}
          autoFocus
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Chase the data room, revisit after their round closes…"
          aria-label="Task"
          className="h-6 min-w-0 bg-transparent font-serif text-head outline-none placeholder:text-graphite"
        />
        {records.length === 0 ? null : (
          <ul aria-label="About" className="flex flex-wrap gap-1.5">
            {records.map((r) => (
              <li
                key={r.id}
                data-task-chip
                className="flex h-6 items-center gap-1.5 rounded-md border border-rule bg-paper pr-1 pl-2"
              >
                <KindIcon of={{ kind: r.kind }} />
                <span className="text-label">{r.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${r.name}`}
                  onClick={() =>
                    setRecords((rs) => rs.filter((x) => x.id !== r.id))
                  }
                  className="focus-ring flex text-graphite hover:text-foreground"
                >
                  <icon.close className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {error === null ? null : (
          <p role="alert" className="text-label text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-4">
          <DayPopover
            today={today}
            due={due}
            onPick={setDue}
            focusAfterPick={toWords}
            trigger={
              <FootField
                mark={<Calendar />}
                set={due !== null}
                aria-label="Due date"
              >
                {due === null ? 'Due date' : dueLabel(due, today)}
              </FootField>
            }
          />
          {/* One member has no one to hand a task to. */}
          {members !== null && members.length > 1 ? (
            <MemberSheet
              me={me}
              members={members}
              selected={assignee.id}
              onPick={setAssignee}
              focusAfterPick={toWords}
              trigger={
                <FootField mark={<User />} set aria-label="Assigned to">
                  {assignee.id === me.id
                    ? 'Assigned to you'
                    : `Assigned to ${named}`}
                </FootField>
              }
            />
          ) : null}
          <AboutSheet
            records={records}
            onPick={(r) => setRecords((rs) => [...rs, r])}
            focusAfterPick={toWords}
          />
        </div>
        {editing === null ? (
          <Switch
            checked={createMore}
            onCheckedChange={onCreateMore}
            className="pr-2"
          >
            Create more
          </Switch>
        ) : null}
        <DialogClose asChild>
          <Button type="button" variant="outline" shortcut="Esc">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" pending={pending} shortcut="↵">
          {pending ? 'Saving…' : editing === null ? 'Create task' : 'Save'}
        </Button>
      </DialogFooter>
    </form>
  )
}

/**
 * A field in the window's foot: a quiet button, a 16px mark and its label,
 * no border; graphite until it holds a value. Forwards its props, so a
 * popover trigger can wrap it.
 */
function FootField({
  mark,
  set,
  children,
  className,
  ...props
}: ComponentProps<'button'> & {
  mark: ReactNode
  set: boolean
}) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        'focus-ring flex h-7 shrink-0 items-center gap-1.5 text-ui transition-colors duration-150 hover:text-foreground',
        set ? 'text-foreground' : 'text-graphite',
        className,
      )}
    >
      <span aria-hidden className="flex shrink-0 text-graphite">
        {mark}
      </span>
      {children}
    </button>
  )
}

/** The workspace's members, once; null until they load. */
function useMembers(): ReadonlyArray<Member> | null {
  const [members, setMembers] = useState<ReadonlyArray<Member> | null>(null)
  useEffect(() => {
    let alive = true
    listUsers()
      .then((users) => {
        if (alive) setMembers(users.map((u) => ({ id: u.id, name: u.name })))
      })
      .catch(() => {
        if (alive) setMembers([])
      })
    return () => {
      alive = false
    }
  }, [])
  return members
}

/** Who the task lands on: `You` first, the rest by name, a tick on the one it has. */
function MemberSheet({
  me,
  members,
  selected,
  onPick,
  trigger,
  focusAfterPick,
}: {
  me: Member
  members: ReadonlyArray<Member>
  selected: string
  onPick: (m: Member) => void
  trigger: ReactElement
  /** Takes focus when the sheet closes on a pick, not on `Esc`. */
  focusAfterPick: () => void
}) {
  const [open, setOpen] = useState(false)
  const picked = useRef(false)
  const ordered = [
    me,
    ...members
      .filter((m) => m.id !== me.id)
      .sort((a, b) => a.name.localeCompare(b.name)),
  ]
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) picked.current = false
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-60 p-0"
        onCloseAutoFocus={(e) => {
          if (!picked.current) return
          picked.current = false
          e.preventDefault()
          focusAfterPick()
        }}
      >
        <ul
          aria-label="Assign to"
          className="flex max-h-64 flex-col overflow-y-auto"
        >
          {ordered.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                onClick={() => {
                  onPick(m)
                  picked.current = true
                  setOpen(false)
                }}
                aria-current={m.id === selected ? 'true' : undefined}
                className="focus-ring-inset flex h-8 w-full items-center gap-2.5 px-3 text-left text-ui hover:bg-bone focus-visible:bg-bone"
              >
                <InitialsMark name={m.name} size="xs" />
                <span className="min-w-0 flex-1 truncate">
                  {m.id === me.id ? 'You' : m.name}
                </span>
                {m.id === selected ? (
                  <Checkmark aria-hidden className="shrink-0" />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

type AboutHit = TaskRecord & { name: string }

/**
 * `About`: what the task is about. Before a word is typed it lists the
 * page's own record, then the records tasks were last made about; a word
 * searches companies, people, deals, spaces and custom records.
 */
function AboutSheet({
  records,
  onPick,
  focusAfterPick,
}: {
  records: ReadonlyArray<TaskRecord>
  onPick: (r: TaskRecord) => void
  focusAfterPick: () => void
}) {
  const search = useCallback(
    async (q: string): Promise<ReadonlyArray<AboutHit>> => {
      const on = new Set(records.map((r) => r.id))
      const term = q.trim()
      if (term === '') {
        const page = pageTaskSubject()
        const likely = await listLikelyTaskRecords()
        const all = [...(page === null ? [] : [page]), ...likely]
        return all.filter(
          (r, i) => !on.has(r.id) && all.findIndex((x) => x.id === r.id) === i,
        )
      }
      const found = await searchEntities({
        data: { q: term, kinds: [...TASK_RECORD_KINDS] },
      })
      return found.filter((r) => !on.has(r.id))
    },
    [records],
  )
  return (
    <PickPopover
      align="start"
      eager
      placeholder="Search records…"
      search={search}
      lead={(hit) => <KindIcon of={{ kind: hit.kind }} />}
      onPick={(hit) => {
        onPick(hit)
        return Promise.resolve()
      }}
      focusAfterPick={focusAfterPick}
      trigger={
        <FootField mark={<Link />} set={false}>
          About
        </FootField>
      }
    />
  )
}

/**
 * `+ New task` as a list's last row, its key in the end lane: a composer
 * row that opens the task window, on the page's own record if it has one.
 */
export function TaskComposerRow() {
  return (
    <button
      type="button"
      data-composer-row
      onClick={() => openNewTask()}
      className="focus-ring-inset flex h-ledger-row w-full min-w-0 items-center gap-3 px-(--inset) text-left transition-colors duration-150 ease-out-quart hover:bg-bone"
    >
      <span
        aria-hidden
        className="w-3.5 shrink-0 text-center mono text-ui text-primary"
      >
        +
      </span>
      <span className="min-w-0 flex-1 truncate text-body text-graphite">
        New task
      </span>
      <kbd className="shrink-0 mono text-micro text-graphite">T</kbd>
    </button>
  )
}
