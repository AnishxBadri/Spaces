import { ADMIN_ACCEPTS_SPACE } from '#/lib/inbox/new-space'
import { Link, useRouter } from '@tanstack/react-router'
import { Locked } from '#/components/icons'
import { Fragment, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { ReferenceBar } from '#/components/ledger-section'
import { WriteUpButton } from '#/components/meetings/write-up-button'
import { useFinishTask } from '#/components/tasks/finish-task'
import type { MenuTask } from '#/components/tasks/task-menu'
import { LateLane, SmallTaskRow } from '#/components/tasks/task-rows'
import type { RowTask } from '#/components/tasks/task-rows'
import { openNewTask, openTask, useTasksChanged } from '#/lib/tasks/window'
import { Twinkle } from '#/components/twinkle'
import { Button } from '#/components/ui/button'
import type { MoreMenuEntry } from '#/components/ui/more-menu'
import { Tabs } from '#/components/ui/tabs'
import type { TabItem } from '#/components/ui/tabs'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '#/components/ui/tooltip'
import {
  FILTER_ORDER,
  folded,
  foldSummary,
  inFilter,
} from '#/lib/today/needs-you'
import type {
  NeedsFilter,
  NeedsYouKind,
  ReadoutFilter,
} from '#/lib/today/needs-you'
import type {
  Proposal,
  ProposalGroup,
  ProposalLeaf,
} from '#/lib/today/proposals'
import { useHotkeys } from '#/lib/use-hotkey'
import { cn } from '#/lib/utils'

/** What every row carries beside its kind's own fields. */
type RowBase = {
  key: string
  /** Orders the row within its kind (`byUrgency`). */
  weight: number
  /** The name of the record AI never reads on this row; null when none. */
  sensitive: string | null
}

/** One ledger row, by kind. */
export type NeedsYouRow =
  | (RowBase & {
      kind: 'task'
      /** One of the reader's own, so the row prints no name. */
      task: RowTask
      /** `6d late`; empty when it is due today. */
      due: string
      late: boolean
    })
  | (RowBase & {
      kind: 'task'
      /** An action item a write-up proposed, decided in place; not yet a task. */
      proposal: ProposalLeaf
      /** The meeting it was read from, which the row opens; null when none. */
      meetingId: string | null
      /** Its age, or its time today; null until the clock is read. */
      figure: string | null
    })
  | (RowBase & {
      kind: 'deal'
      id: string
      name: string
      /** The stage's label: `Diligence`. */
      stage: string
      days: number
      /** The stage's median days; null before the stage has one. */
      median: number | null
      /** The deal's owner. */
      who: string | null
    })
  | (RowBase & {
      kind: 'mark'
      holdingId: string
      company: string
      /** The holding's value, `$3.0M`; null when it cannot be priced. */
      value: string | null
      /** Days since the last mark; null when never marked. */
      age: number | null
    })
  | (RowBase & {
      kind: 'review'
      /** One proposal, or a group of them over its children. */
      proposal: Proposal
      /** Its age, or its time today; null until the clock is read. */
      figure: string | null
    })
  | (RowBase & {
      kind: 'meeting'
      id: string
      title: string
      record: string | null
      /** The first external participant. */
      who: string | null
      /** `2d`, or the time for a meeting today; null until the clock is read. */
      figure: string | null
    })
  | (RowBase & {
      kind: 'import'
      batchId: string
      filename: string
      /** The rows waiting: `214 rows`. */
      rows: string
      /** The day it was staged, or the time today; null until the clock is read. */
      figure: string | null
    })

/** A task due, as against an action item a write-up proposed. */
type DueTaskRow = Extract<NeedsYouRow, { task: RowTask }>

const isDueTask = (r: NeedsYouRow): r is DueTaskRow =>
  r.kind === 'task' && 'task' in r

const SEGMENT_LABEL: Record<NeedsYouKind, string> = {
  task: 'Tasks',
  meeting: 'Meetings',
  deal: 'Deals',
  mark: 'Marks',
  review: 'Review',
  import: 'Imports',
}

const EMPTY: Record<NeedsFilter, string> = {
  all: 'Nothing needs you.',
  task: 'No tasks due.',
  meeting: 'No meetings to write up.',
  deal: 'No idle deals.',
  mark: 'No stale marks.',
  review: 'Nothing to review.',
  import: 'No imports waiting.',
  overdue: 'Nothing overdue.',
  pastMedian: 'No deals past their stage median.',
  oldestMark: 'No stale marks.',
}

/**
 * The lanes every row shares, so a column reads straight down the list. An
 * empty action or who lane is not drawn: its width goes to the body.
 */
const LANE = {
  kind: 'w-16 shrink-0 label-caps text-graphite',
  mark: 'flex w-3.5 shrink-0 items-center justify-center',
  action: 'flex w-30 shrink-0 items-center',
  who: 'w-30 shrink-0 truncate text-label text-graphite',
  figure: 'w-12 shrink-0 text-right mono text-micro',
  more: 'flex w-6 shrink-0 items-center justify-center',
}

/**
 * The primary and its context, the body lane between the mark and action.
 * The context gives up its width before the primary loses a letter.
 */
function Body({
  primary,
  context,
  mono = false,
}: {
  primary: ReactNode
  context?: ReactNode
  /** The context is money or a domain. */
  mono?: boolean
}) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span className="min-w-0 truncate text-body text-foreground">
        {primary}
      </span>
      {context === undefined || context === null ? null : (
        <span
          className={cn(
            'min-w-0 shrink-[999] truncate text-graphite',
            mono ? 'mono text-micro' : 'text-label',
          )}
        >
          {context}
        </span>
      )}
    </span>
  )
}

/** The who lane, or nothing when the row has no person. */
function Who({ name }: { name: string | null }) {
  return name === null ? null : <span className={LANE.who}>{name}</span>
}

/** A lock in the mark slot: the record on this row is never read by AI. */
function SensitiveMark({ name }: { name: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-sensitive
          tabIndex={0}
          aria-label={`Sensitive · AI never reads ${name}`}
          className="focus-ring flex text-graphite"
        >
          <Locked className="size-4" aria-hidden />
        </span>
      </TooltipTrigger>
      <TooltipContent>Sensitive · AI never reads {name}</TooltipContent>
    </Tooltip>
  )
}

const rowTarget =
  'focus-ring-inset flex min-w-0 flex-1 items-center gap-3 self-stretch text-left'

/** What a Review row's verbs reach. */
export type ProposalActions = {
  decide: (leaf: ProposalLeaf, verb: 'accept' | 'dismiss') => void
  acceptAll: (group: ProposalGroup) => void
  /** The reader may add an option to an attribute, for everyone. */
  canAddOption: boolean
  /** The reader is an admin: only an admin decides a proposed space or split. */
  isAdmin: boolean
  /** A child's figure: its age, or its time today; null until the clock is read. */
  since: (at: string) => string | null
}

const verbLink =
  'focus-ring shrink-0 text-label whitespace-nowrap text-foreground hover:underline'

/**
 * The who and figure lanes, which the row's verbs replace while it is
 * hovered or holds the reticle; the row goes bone with them.
 */
function VerbLanes({
  who,
  figure,
  verbs,
}: {
  who: string | null
  figure: string | null
  verbs: ReactNode
}) {
  return (
    <span className="relative flex shrink-0 items-center gap-3 self-stretch">
      {/* Kept with no person: the lane is where the verbs land on hover. */}
      <span
        className={cn(
          LANE.who,
          'group-focus-within:invisible group-hover:invisible',
        )}
      >
        {who}
      </span>
      <span
        className={cn(
          LANE.figure,
          'text-graphite group-focus-within:invisible group-hover:invisible',
        )}
      >
        {figure}
      </span>
      <span
        data-verbs
        className="absolute inset-y-0 right-0 hidden items-center gap-2 bg-bone pl-3 group-focus-within:flex group-hover:flex"
      >
        {verbs}
      </span>
    </span>
  )
}

/** A proposed space or split before a member: an admin decides it, so it has no verbs. */
const adminDecides = (leaf: ProposalLeaf, actions: ProposalActions) =>
  leaf.target.kind === 'suggestion' &&
  (leaf.target.item.kind === 'space_propose' ||
    leaf.target.item.kind === 'space_split') &&
  !actions.isAdmin

/** A proposal's two verbs: Dismiss, then its primary. */
function LeafVerbs({
  leaf,
  actions,
}: {
  leaf: ProposalLeaf
  actions: ProposalActions
}) {
  const t = leaf.target
  if (adminDecides(leaf, actions))
    return (
      <span className="text-label whitespace-nowrap text-graphite">
        {ADMIN_ACCEPTS_SPACE}
      </span>
    )
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        shortcut="D"
        {...(leaf.dismissTitle === null
          ? {}
          : { 'aria-label': leaf.dismissTitle })}
        onClick={() => actions.decide(leaf, 'dismiss')}
      >
        {leaf.dismiss}
      </Button>
      {t.kind === 'duplicate' ? (
        <Button asChild size="xs" shortcut="A">
          <Link to="/review" search={leaf.review}>
            {leaf.primary}
          </Link>
        </Button>
      ) : t.option !== null && !actions.canAddOption ? null : (
        <Button
          size="xs"
          shortcut="A"
          onClick={() => actions.decide(leaf, 'accept')}
        >
          {leaf.primary}
        </Button>
      )}
    </>
  )
}

/** One proposal's lanes; a group's child draws a rule in its mark slot. */
function LeafLanes({
  leaf,
  figure,
  lock,
  actions,
  child = false,
  onBody,
}: {
  leaf: ProposalLeaf
  figure: string | null
  lock: ReactNode
  actions: ProposalActions
  child?: boolean
  /** What the body opens in place of Review; null opens nothing. */
  onBody?: (() => void) | null | undefined
}) {
  return (
    <>
      {child ? (
        <span aria-hidden className={cn(LANE.mark, 'self-stretch')}>
          <span data-child-rule className="h-full border-l border-rule" />
        </span>
      ) : (
        <span className={LANE.mark}>{lock}</span>
      )}
      {onBody === undefined ? (
        <Link to="/review" search={leaf.review} className={rowTarget}>
          <Body primary={leaf.subject} context={leaf.line} />
        </Link>
      ) : onBody === null ? (
        <span className={rowTarget}>
          <Body primary={leaf.subject} context={leaf.line} />
        </span>
      ) : (
        <button type="button" onClick={onBody} className={rowTarget}>
          <Body primary={leaf.subject} context={leaf.line} />
        </button>
      )}
      <VerbLanes
        who={leaf.who}
        figure={figure}
        verbs={<LeafVerbs leaf={leaf} actions={actions} />}
      />
      <span className={LANE.more} />
    </>
  )
}

/** A group's way out: Review on its space or run, or the Ask thread. */
function GroupVerbs({
  group,
  actions,
}: {
  group: ProposalGroup
  actions: ProposalActions
}) {
  const of = group.of
  switch (of.kind) {
    case 'discovery':
    case 'space_answers':
      return (
        <Link to="/review" search={{ space: of.spaceId }} className={verbLink}>
          Open in Review ›
        </Link>
      )
    case 'column_run':
      return (
        <>
          <Link to="/review" className={verbLink}>
            Open in Review ›
          </Link>
          {of.attributeSlug === null || of.taken === 0 ? null : (
            <Button
              size="xs"
              shortcut="A"
              onClick={() => actions.acceptAll(group)}
            >
              Accept all {of.taken}
            </Button>
          )}
        </>
      )
    case 'ask_cards':
      return (
        <Link to="/ask" search={{ thread: of.threadId }} className={verbLink}>
          Open thread ›
        </Link>
      )
  }
}

/** A group's lanes: ▸/▾ in the mark slot; the body opens its children. */
function GroupLanes({
  group,
  figure,
  open,
  onToggle,
  actions,
}: {
  group: ProposalGroup
  figure: string | null
  open: boolean
  onToggle: () => void
  actions: ProposalActions
}) {
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={rowTarget}
      >
        <span
          aria-hidden
          className={cn(LANE.mark, 'mono text-micro text-graphite')}
        >
          {open ? '▾' : '▸'}
        </span>
        <Body primary={group.subject} context={group.line} />
      </button>
      <VerbLanes
        who={group.who}
        figure={figure}
        verbs={<GroupVerbs group={group} actions={actions} />}
      />
      <span className={LANE.more} />
    </>
  )
}

/** The lanes of one row after the kind lane: every row but a task due. */
function RowLanes({
  row,
  onOpen,
  dealScale,
  actions,
  expanded,
  onToggle,
}: {
  row: Exclude<NeedsYouRow, DueTaskRow>
  /** The longest deal's days: the length that fills a reference bar. */
  dealScale: number
  onOpen: (row: NeedsYouRow) => void
  actions: ProposalActions
  /** A group row's children are showing. */
  expanded: boolean
  onToggle: () => void
}) {
  const lock =
    row.sensitive === null ? null : <SensitiveMark name={row.sensitive} />
  switch (row.kind) {
    case 'task':
      // An action item is not a task until someone presses Add task, so
      // Review never lists it: its body opens the meeting it came from.
      return (
        <LeafLanes
          leaf={row.proposal}
          figure={row.figure}
          lock={lock}
          actions={actions}
          onBody={row.meetingId === null ? null : () => onOpen(row)}
        />
      )
    case 'deal':
      return (
        <>
          <span className={LANE.mark}>{lock}</span>
          <Link
            to="/deals/$dealId"
            params={{ dealId: row.id }}
            className={rowTarget}
          >
            <Body primary={row.name} context={row.stage} />
            {/* A number is never alone beside a median: the bar is the
                days against the stage's median tick. */}
            <span
              className={LANE.action}
              title={
                row.median === null
                  ? 'No median for this stage yet'
                  : `Median ${Math.round(row.median)}d in ${row.stage}`
              }
            >
              <ReferenceBar
                value={row.days}
                median={row.median}
                scale={dealScale}
              />
            </span>
            <Who name={row.who} />
            <span className={cn(LANE.figure, 'text-destructive')}>
              {row.days}d
            </span>
          </Link>
          <span className={LANE.more} />
        </>
      )
    case 'mark':
      return (
        <>
          <span className={LANE.mark}>{lock}</span>
          <button
            type="button"
            onClick={() => onOpen(row)}
            className={rowTarget}
          >
            <Body primary={row.company} context={row.value} mono />
            <span className={cn(LANE.figure, 'text-destructive')}>
              {row.age === null ? null : `${row.age}d`}
            </span>
          </button>
          <span className={LANE.more} />
        </>
      )
    case 'review':
      return row.proposal.kind === 'group' ? (
        <GroupLanes
          group={row.proposal}
          figure={row.figure}
          open={expanded}
          onToggle={onToggle}
          actions={actions}
        />
      ) : (
        <LeafLanes
          leaf={row.proposal}
          figure={row.figure}
          lock={lock}
          actions={actions}
        />
      )
    case 'meeting':
      return (
        <>
          <span className={LANE.mark}>{lock}</span>
          <button
            type="button"
            onClick={() => onOpen(row)}
            className={rowTarget}
          >
            <Body primary={row.title} context={row.record} />
          </button>
          <span className={LANE.action}>
            <WriteUpButton interactionId={row.id} />
          </span>
          <Who name={row.who} />
          <span className={cn(LANE.figure, 'text-graphite')}>{row.figure}</span>
          <span className={LANE.more} />
        </>
      )
    case 'import':
      return (
        <>
          {/* Never sensitive: a staged batch names no record yet. The kind
              lane already says IMPORT, so no glyph beside it (Kinds). */}
          <span className={LANE.mark} />
          <Link
            to="/import/$batchId"
            params={{ batchId: row.batchId }}
            className={rowTarget}
          >
            <Body primary={row.filename} />
            <span className={LANE.who}>{row.rows}</span>
            <span className={cn(LANE.figure, 'text-graphite')}>
              {row.figure}
            </span>
          </Link>
          <span className={LANE.more} />
        </>
      )
  }
}

/** The rows' kind tabs: one per kind with rows, its count beside it. */
function kindSegments(
  rows: ReadonlyArray<NeedsYouRow>,
): Array<TabItem<NeedsFilter>> {
  return FILTER_ORDER.flatMap((k) => {
    const count = rows.filter((r) => r.kind === k).length
    return count > 0 ? [{ id: k, label: SEGMENT_LABEL[k], count }] : []
  })
}

const rowClass =
  'group focus-ring-inset flex h-ledger-row items-center gap-3 border-b border-rule px-(--inset) transition-colors duration-150 ease-out-quart hover:bg-bone'

/**
 * Needs you: one ledger in urgency order, the page's folder. Its tabs are
 * `Needs you n`, the unfiltered ledger, then each kind with rows and its
 * count (a readout's filter rides after the first while it is on);
 * the rows share fixed lanes — kind, mark, body, action, who, figure, `···`,
 * an empty action or who lane left out; the list folds at eight and ends in
 * the task composer.
 * - The caller orders the rows (`byUrgency`) and owns the filter, so a
 *   readout on the page can set it.
 * - A task due is the Tasks page's small row, the kind lane led in front
 *   of its box: the box or `X` finishes it with `Undo`, its words or `↵`
 *   open the task window over the page.
 * - A Review row is one proposal, decided in place by its hover verbs, or a
 *   group whose ▸ opens its children under it. An action item is a Tasks
 *   row decided the same way, after the tasks due.
 * - `J`/`K` move the reticle; on a focused row `↵` opens it, `X` completes
 *   a task, and on a proposal `A` is its primary and `D` dismisses it.
 */
export function NeedsYou({
  rows,
  filter,
  onFilter,
  readout,
  loading,
  reload,
  onOpen,
  taskMenu,
  onCreated,
  washes,
  actions,
}: {
  rows: ReadonlyArray<NeedsYouRow>
  filter: NeedsFilter
  onFilter: (filter: NeedsFilter) => void
  /** The readout whose filter is on, drawn as a segment after `All`. */
  readout: { id: ReadoutFilter; label: string } | null
  /** The attention read is still coming: its rows are not in yet. */
  loading: boolean
  /**
   * Re-reads the rows once a task is finished, so it has left them. Omitted,
   * the router's read does it, as on Today, whose rows the loader reads.
   */
  reload?: (() => Promise<unknown>) | undefined
  /** Opens a meeting, a mark or an action item's meeting in place; links open the rest. */
  onOpen: (row: NeedsYouRow) => void
  taskMenu: (task: MenuTask) => Array<MoreMenuEntry>
  /** A task was made, from this row or any other door: its id, for the wash. */
  onCreated: (id: string) => void
  washes: (id: string) => boolean
  actions: ProposalActions
}) {
  const router = useRouter()
  const finisher = useFinishTask({ reload })
  useTasksChanged((change) => {
    if (change.kind === 'created') onCreated(change.id)
  })
  const [open, setOpen] = useState(false)
  // Groups showing their children, by row key.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const list = useRef<HTMLOListElement>(null)
  const inView = inFilter(rows, filter)
  const shown = folded(inView, open)
  const hidden = inView.slice(shown.length)
  const dealScale = Math.max(
    1,
    ...rows.map((r) => (r.kind === 'deal' ? r.days : 0)),
  )

  const tabs: Array<TabItem<NeedsFilter>> = [
    { id: 'all', label: 'Needs you', count: rows.length },
    ...(readout === null
      ? []
      : [
          {
            id: readout.id,
            label: readout.label,
            count: inFilter(rows, readout.id).length,
            showZero: true,
          },
        ]),
    ...kindSegments(rows),
  ]

  const toggle = (key: string) =>
    setExpanded((was) => {
      const next = new Set(was)
      if (!next.delete(key)) next.add(key)
      return next
    })

  /** What a key does on a proposal: ↵ opens it in Review, A and D decide it. */
  function leafKeys(leaf: ProposalLeaf): Map<string, () => void> {
    const review = () =>
      void router.navigate({ to: '/review', search: leaf.review })
    const t = leaf.target
    const primary =
      t.kind === 'duplicate'
        ? review
        : t.option !== null && !actions.canAddOption
          ? null
          : () => actions.decide(leaf, 'accept')
    if (adminDecides(leaf, actions)) return new Map([['Enter', review]])
    return new Map([
      ['Enter', review],
      ['d', () => actions.decide(leaf, 'dismiss')],
      ...(primary === null ? [] : [['a', primary] as const]),
    ])
  }

  /** What a key does on a row: ↵ opens it the way a click on its body would. */
  function rowKeys(row: NeedsYouRow): Map<string, () => void> {
    switch (row.kind) {
      case 'task': {
        if (!('proposal' in row))
          return new Map([
            ['Enter', () => openTask(row.task)],
            ['x', () => finisher.finish(row.task)],
          ])
        const keys = leafKeys(row.proposal)
        keys.delete('Enter')
        if (row.meetingId !== null) keys.set('Enter', () => onOpen(row))
        return keys
      }
      case 'deal':
        return new Map([
          [
            'Enter',
            () =>
              void router.navigate({
                to: '/deals/$dealId',
                params: { dealId: row.id },
              }),
          ],
        ])
      case 'import':
        return new Map([
          [
            'Enter',
            () =>
              void router.navigate({
                to: '/import/$batchId',
                params: { batchId: row.batchId },
              }),
          ],
        ])
      case 'review': {
        const p = row.proposal
        if (p.kind === 'leaf') return leafKeys(p)
        const of = p.of
        return new Map([
          ['Enter', () => toggle(row.key)],
          ...(of.kind === 'column_run' &&
          of.attributeSlug !== null &&
          of.taken > 0
            ? [['a', () => actions.acceptAll(p)] as const]
            : []),
        ])
      }
      case 'mark':
      case 'meeting':
        return new Map([['Enter', () => onOpen(row)]])
    }
  }

  /** The reticle: J and K focus the next or previous row, children too. */
  function move(step: 1 | -1) {
    const items =
      list.current === null
        ? []
        : [...list.current.querySelectorAll<HTMLLIElement>('li[data-row]')]
    const at = items.findIndex((el) => el === document.activeElement)
    const next =
      at === -1
        ? step === 1
          ? 0
          : items.length - 1
        : Math.min(items.length - 1, Math.max(0, at + step))
    items.at(next)?.focus()
  }
  useHotkeys([
    ['j', () => move(1)],
    ['k', () => move(-1)],
  ])

  function onRowKey(
    e: KeyboardEvent<HTMLLIElement>,
    keys: Map<string, () => void>,
  ) {
    // Only the row itself: a key on a control inside it is the control's.
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey)
      return
    const run = keys.get(e.key === 'Enter' ? e.key : e.key.toLowerCase())
    if (run === undefined) return
    e.preventDefault()
    run()
  }

  return (
    <section aria-label="Needs you" className="flex flex-col">
      <Tabs
        label="Needs you by kind"
        items={tabs}
        value={filter}
        onValueChange={(id) => {
          setOpen(false)
          onFilter(id)
        }}
      >
        <ol ref={list}>
          {shown.map((r) => {
            if (isDueTask(r))
              return (
                <SmallTaskRow
                  key={r.key}
                  frame={{
                    // The small row's box lane is wider than the ledger's
                    // mark lane, so its kind lane gives the difference back
                    // and the task's words start where every body does.
                    lead: <span className={cn(LANE.kind, 'w-13')}>task</span>,
                    li: {
                      'data-needs-row': 'task',
                      tabIndex: -1,
                      onKeyDown: (e) => onRowKey(e, rowKeys(r)),
                      className: 'group focus-ring-inset',
                    },
                  }}
                  task={r.task}
                  phase={finisher.phaseOf(r.task.id)}
                  onToggle={() => finisher.finish(r.task)}
                  onOpen={() => openTask(r.task)}
                  menu={taskMenu(r.task)}
                  who={null}
                  records={false}
                  wash={washes(r.task.id)}
                  end={
                    <span className="flex items-center gap-2">
                      {r.sensitive === null ? null : (
                        <SensitiveMark name={r.sensitive} />
                      )}
                      <LateLane
                        label={r.due === '' ? null : r.due}
                        size="small"
                      />
                    </span>
                  }
                />
              )
            const children =
              r.kind === 'review' &&
              r.proposal.kind === 'group' &&
              expanded.has(r.key)
                ? r.proposal.children
                : []
            return (
              <Fragment key={r.key}>
                <li
                  data-row
                  data-needs-row={r.kind}
                  tabIndex={-1}
                  onKeyDown={(e) => onRowKey(e, rowKeys(r))}
                  className={cn(
                    rowClass,
                    (r.kind === 'review' || r.kind === 'task') &&
                      'focus-within:bg-bone',
                  )}
                >
                  <span className={LANE.kind}>{r.kind}</span>
                  <RowLanes
                    row={r}
                    dealScale={dealScale}
                    onOpen={onOpen}
                    actions={actions}
                    expanded={expanded.has(r.key)}
                    onToggle={() => toggle(r.key)}
                  />
                </li>
                {children.map((c) => (
                  <li
                    key={c.key}
                    data-row
                    data-needs-child
                    tabIndex={-1}
                    onKeyDown={(e) => onRowKey(e, leafKeys(c))}
                    className={cn(rowClass, 'focus-within:bg-bone')}
                  >
                    <span className={LANE.kind} />
                    <LeafLanes
                      leaf={c}
                      figure={actions.since(c.at)}
                      lock={null}
                      actions={actions}
                      child
                    />
                  </li>
                ))}
              </Fragment>
            )
          })}
          {loading &&
          (filter === 'all' || filter === 'review' || filter === 'task') ? (
            <li
              data-needs-loading
              className="flex h-ledger-row items-center gap-3 border-b border-rule px-(--inset)"
            >
              <span className={LANE.kind} />
              <span className={LANE.mark}>
                <Twinkle />
              </span>
              <span className="text-label text-graphite">
                Loading what needs you
              </span>
            </li>
          ) : inView.length === 0 ? (
            <li className="flex h-ledger-row items-center border-b border-rule px-(--inset) text-ui text-graphite">
              {EMPTY[filter]}
            </li>
          ) : null}
          {hidden.length > 0 ? (
            <li className="border-b border-rule">
              <button
                type="button"
                data-fold
                onClick={() => setOpen(true)}
                className="group/fold focus-ring-inset flex h-ledger-row w-full items-center justify-between gap-3 px-(--inset) text-left"
              >
                <span className="min-w-0 truncate text-label text-graphite">
                  {foldSummary(hidden)}
                </span>
                <span className="shrink-0 text-label text-foreground group-hover/fold:underline">
                  Show all ›
                </span>
              </button>
            </li>
          ) : null}
          <li>
            <button
              type="button"
              data-composer-row
              onClick={() => openNewTask()}
              className="focus-ring-inset flex h-ledger-row w-full items-center gap-3 px-(--inset) text-left transition-colors duration-150 ease-out-quart hover:bg-bone"
            >
              <span
                aria-hidden
                className="w-16 shrink-0 mono text-ui text-primary"
              >
                +
              </span>
              <span className={LANE.mark} />
              <span className="min-w-0 flex-1 truncate text-body text-graphite">
                New task
              </span>
              <kbd className="shrink-0 mono text-micro text-graphite">T</kbd>
            </button>
          </li>
        </ol>
      </Tabs>
    </section>
  )
}
