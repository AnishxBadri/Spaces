import { Link } from '@tanstack/react-router'
import { Checkmark } from '#/components/icons'
import type { ReactNode } from 'react'
import {
  alsoCreateWhy,
  landingRows,
  referenceLands,
  verdictSentence,
  whyOf,
} from '@spaces/core/import/plan'
import { NoLandTail } from '#/components/import/import-wizard'
import { PageHeader } from '#/components/page-header'
import { ReadoutStrip, countReadout } from '#/components/record/record-parts'
import type { CountCell } from '#/components/record/record-parts'
import { Badge } from '#/components/ui/badge'
import { Button } from '#/components/ui/button'
import { cn } from '#/lib/utils'
import type {
  CollisionDecision,
  ImportAlsoCreate,
  ImportVerdict,
  ObjectCount,
  PlanCounts,
  RowPlan,
} from '@spaces/core/import/plan'
import type {
  ImportPreviewView,
  PreviewFilter,
  PreviewRow,
} from '#/lib/import/plan'
import type { PreviewSpaces } from '#/lib/import/filings'

/**
 * The preview step: the dry run, drawn from the stored
 * plans. Copied, not designed — the header is `PageHeader` with the verdict
 * sentence as its title, the counts are the shipped `ReadoutStrip`, and the
 * rows keep the ledger rhythm (fixed lanes on rules, a mono lane the row ends
 * on, a square badge for the verdict). The only commentary is the head's
 * caps line and the one mono foot line; a row carries values.
 */

/** A row's verdict as its square badge, in sentence case: `No land`. */
export const BADGE: Record<ImportVerdict, { color: string; label: string }> = {
  attach: { color: 'blue', label: 'Attach' },
  create: { color: 'emerald', label: 'Create' },
  collide: { color: 'amber', label: 'Collide' },
  'no-land': { color: 'rose', label: 'No land' },
  merged: { color: 'slate', label: 'Merged' },
  skip: { color: 'slate', label: 'Skip' },
}

// ---------------------------------------------------------------------------
// Header + strip
// ---------------------------------------------------------------------------

export function PreviewHeader({
  counts,
  objects,
  filename,
  onBack,
  backing,
  onCommit,
  committing = false,
}: {
  counts: PlanCounts
  /** The rows' object and what their references make or attach, by object. */
  objects?: { plural: string; related: ReadonlyArray<ObjectCount> }
  filename: string
  onBack: () => void
  backing: boolean
  /** Armed only when nothing waits on a decision and a row would land. */
  onCommit?: () => void
  committing?: boolean
}) {
  const landing = landingRows(counts)
  return (
    <PageHeader
      eyebrow="Import · Records"
      title={verdictSentence(counts, objects)}
      description={
        <span className="tabular">
          {filename} · {counts.total.toLocaleString('en-US')} rows · nothing
          written yet
        </span>
      }
      action={
        <>
          <Button variant="outline" pending={backing} onClick={onBack}>
            Back to mapping
          </Button>
          <Button
            shortcut="⌘↵"
            disabled={!onCommit || backing}
            pending={committing}
            {...(onCommit ? { onClick: onCommit } : {})}
          >
            Commit {landing.toLocaleString('en-US')} rows
          </Button>
        </>
      }
    />
  )
}

export function PreviewStrip({
  counts,
  batchId,
}: {
  counts: PlanCounts
  batchId: string
}) {
  const to = `/import/${batchId}`
  return (
    <ReadoutStrip
      className="border-b border-rule px-(--inset)"
      readouts={(
        [
          {
            label: 'Create',
            value: counts.create,
            to,
            search: { show: 'create' },
          },
          {
            label: 'Attach',
            value: counts.attach,
            to,
            search: { show: 'attach' },
          },
          {
            label: 'Will not land',
            value: counts.noLand,
            tone: 'bad',
            to,
            search: { show: 'noland' },
          },
          {
            label: 'Collide',
            value: counts.collide,
            tone: 'warn',
            to,
            search: { show: 'decide' },
          },
          { label: 'Cells skipped', value: counts.cellsSkipped },
        ] satisfies Array<CountCell>
      ).map(countReadout)}
    />
  )
}

/**
 * Under the strip, one mono line per space the batch will file into, with
 * its count, then the rows whose labels match no space. Nothing when no row
 * names a space.
 */
export function PreviewSpacesLines({
  spaces,
}: {
  spaces: PreviewSpaces | null
}) {
  if (spaces === null) return null
  return (
    <ul
      aria-label="Spaces"
      className="flex flex-col gap-1 px-(--inset) mono text-micro text-graphite"
    >
      {spaces.lines.map((line) => (
        <li key={line.id} className="tabular">
          {line.name} · {line.count.toLocaleString('en-US')} to file
        </li>
      ))}
      {spaces.unmatched > 0 ? (
        <li className="tabular text-warning">
          {spaces.unmatched.toLocaleString('en-US')}{' '}
          {spaces.unmatched === 1 ? 'row matches' : 'rows match'} no space
        </li>
      ) : null}
    </ul>
  )
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/**
 * What the row writes: the record its reference found (`→ Ohmium`), else
 * the count of attributes plus identity keys.
 */
export function whatLands(plan: RowPlan): string {
  if (plan.verdict !== 'attach' && plan.verdict !== 'create') return ''
  const reference = referenceLands(plan)
  if (reference !== '') return reference
  const n = Object.keys(plan.patch).length + Object.keys(plan.identity).length
  return `${n} value${n === 1 ? '' : 's'}`
}

function RecordLane({
  view,
  plan,
}: {
  view: ImportPreviewView
  plan: RowPlan
}): ReactNode {
  const id = plan.entityId
  if (id === undefined) return null
  const name = view.matched[id] ?? id.slice(0, 8)
  const cls = 'focus-ring text-foreground hover:underline'
  if (view.object.kind === 'company')
    return (
      <Link
        to="/companies/$companyId"
        params={{ companyId: id }}
        className={cls}
      >
        {name}
      </Link>
    )
  if (view.object.kind === 'person')
    return (
      <Link to="/people/$personId" params={{ personId: id }} className={cls}>
        {name}
      </Link>
    )
  return name
}

/** What a row matched by name may be turned into, and the button that does it. */
export type Overrule = (rowNum: number, verdict: 'attach' | 'create') => void

/**
 * A row matched by name: its record, and the one way to overrule the
 * match — create instead, or attach after all.
 */
function NameMatchLane({
  view,
  row,
  disabled,
  onOverrule,
}: {
  view: ImportPreviewView
  row: PreviewRow
  disabled: boolean
  onOverrule: Overrule
}): ReactNode {
  const plan = row.plan
  const id = plan.nameMatch
  if (id === undefined) return null
  const attached = plan.verdict === 'attach'
  const name = Object.hasOwn(view.matched, id)
    ? view.matched[id]
    : (plan.name ?? '')
  return (
    <span className="flex min-w-0 items-center justify-end gap-2">
      {attached ? (
        <span className="min-w-0 truncate">
          <RecordLane view={view} plan={plan} />
        </span>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        aria-label={
          attached
            ? `Create row ${String(row.rowNum)} instead`
            : `Attach row ${String(row.rowNum)} to ${name}`
        }
        onClick={() => onOverrule(row.rowNum, attached ? 'create' : 'attach')}
      >
        {attached ? 'Create instead' : 'Attach instead'}
      </Button>
    </span>
  )
}

function DecisionLane({
  view,
  row,
  disabled,
  onOverrule,
}: {
  view: ImportPreviewView
  row: PreviewRow
  disabled: boolean
  onOverrule: Overrule
}): ReactNode {
  const plan = row.plan
  if (plan.nameMatch !== undefined)
    return (
      <NameMatchLane
        view={view}
        row={row}
        disabled={disabled}
        onOverrule={onOverrule}
      />
    )
  switch (plan.verdict) {
    case 'attach':
      return <RecordLane view={view} plan={plan} />
    case 'create':
      return null
    // A records row stops on its name cell or a required reference — both
    // the sheet's to fix; no mapping decision stops one.
    case 'no-land':
      return <NoLandTail stop="sheet" />
    case 'collide':
      return 'needs a decision'
    case 'merged':
      return `into row ${plan.mergedInto ?? ''}`
    case 'skip':
      return 'skipped'
  }
}

const HEAD = ['Row', 'Name', 'Verdict', 'Why', 'What lands', 'Decision']

function LedgerLanes({
  view,
  row,
  disabled = true,
  onOverrule = () => undefined,
}: {
  view: ImportPreviewView
  row: PreviewRow
  disabled?: boolean
  onOverrule?: Overrule
}) {
  const plan = row.plan
  const badge = BADGE[plan.verdict]
  return (
    <>
      <span className="tabular w-9 shrink-0 text-right mono text-micro text-graphite">
        {row.rowNum}
      </span>
      <span className="w-50 shrink-0 truncate text-ui" title={plan.name ?? ''}>
        {plan.name ?? <span className="text-graphite">—</span>}
      </span>
      <span className="flex w-22 shrink-0">
        <Badge option={{ color: badge.color }} index={0}>
          {badge.label}
        </Badge>
      </span>
      <span
        className="min-w-0 flex-1 truncate text-ui text-graphite"
        title={whyOf(plan, view.header)}
      >
        {whyOf(plan, view.header)}
      </span>
      <span
        className="w-32 shrink-0 truncate text-right mono text-micro text-graphite"
        title={whatLands(plan)}
      >
        {whatLands(plan)}
      </span>
      <span
        className={cn(
          'w-56 shrink-0 truncate text-right mono text-micro',
          plan.verdict === 'no-land' ? 'text-destructive' : 'text-graphite',
        )}
      >
        <DecisionLane
          view={view}
          row={row}
          disabled={disabled}
          onOverrule={onOverrule}
        />
      </span>
    </>
  )
}

/**
 * A secondary create: the record a create-missing reference makes,
 * drawn under the row that carries it, on the same lanes.
 */
function AlsoRow({
  view,
  carrier,
  entry,
}: {
  view: ImportPreviewView
  carrier: number
  entry: ImportAlsoCreate
}) {
  const badge = BADGE.create
  const why = alsoCreateWhy(carrier, entry, view.header)
  const name = entry.plan.name ?? Object.values(entry.plan.identity).at(0)
  const n = Object.keys(entry.plan.identity).length
  return (
    <li className="flex h-10 items-center gap-3 border-b border-rule px-2">
      <span
        aria-hidden
        className="w-9 shrink-0 text-right mono text-micro text-graphite"
      >
        +
      </span>
      <span className="w-50 shrink-0 truncate text-ui" title={name ?? ''}>
        {name ?? <span className="text-graphite">—</span>}
      </span>
      <span className="flex w-22 shrink-0">
        <Badge option={{ color: badge.color }} index={0}>
          {badge.label}
        </Badge>
      </span>
      <span
        className="min-w-0 flex-1 truncate text-ui text-graphite"
        title={why}
      >
        {why}
      </span>
      <span className="w-32 shrink-0 truncate text-right mono text-micro text-graphite">
        {n > 0 ? `${n} value${n === 1 ? '' : 's'}` : ''}
      </span>
      <span className="w-56 shrink-0" />
    </li>
  )
}

function Row({
  view,
  row,
  disabled,
  onOverrule,
}: {
  view: ImportPreviewView
  row: PreviewRow
  disabled?: boolean
  onOverrule?: Overrule
}) {
  return (
    <li
      className={cn(
        'flex h-10 items-center gap-3 border-b border-rule px-2',
        row.plan.verdict === 'no-land' && 'bg-[var(--badge-rose)]',
      )}
    >
      <LedgerLanes
        view={view}
        row={row}
        {...(disabled !== undefined ? { disabled } : {})}
        {...(onOverrule ? { onOverrule } : {})}
      />
    </li>
  )
}

const DECISIONS: Array<CollisionDecision> = [
  'keep-first',
  'keep-second',
  'skip-both',
]

function decisionLabel(
  decision: CollisionDecision,
  first: number,
  second: number,
): string {
  switch (decision) {
    case 'keep-first':
      return `Merge into one · keep row ${first}'s name`
    case 'keep-second':
      return `Keep row ${second} instead`
    case 'skip-both':
      return 'Skip both'
  }
}

/**
 * A collision: its rows in one bone block on a warning rule, and the three
 * decisions under them. The one already taken is pressed.
 */
function CollisionBlock({
  view,
  rows,
  disabled,
  onDecide,
}: {
  view: ImportPreviewView
  rows: Array<PreviewRow>
  disabled: boolean
  onDecide: (rowNum: number, decision: CollisionDecision) => void
}) {
  const first = rows[0]
  const second = rows.at(1)
  if (!second) return <Row view={view} row={first} />
  const taken = first.plan.decision
  return (
    <li className="border-b border-rule py-2">
      <div className="border border-warning bg-bone">
        <ol>
          {rows.map((row) => (
            <li
              key={row.rowNum}
              className="flex h-10 items-center gap-3 border-b border-rule px-2"
            >
              <LedgerLanes view={view} row={row} />
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-2 px-2 py-2">
          {DECISIONS.map((d) => (
            <Button
              key={d}
              size="sm"
              variant={d === 'keep-first' ? 'default' : 'outline'}
              aria-pressed={taken === d}
              disabled={disabled}
              onClick={() => onDecide(first.rowNum, d)}
              className={cn(
                d === 'keep-first' &&
                  'bg-foreground text-background hover:bg-foreground/85',
                d !== 'keep-first' && taken === d && 'bg-selected',
              )}
            >
              {taken === d ? (
                <Checkmark className="size-4" aria-hidden />
              ) : null}
              {decisionLabel(d, first.rowNum, second.rowNum)}
            </Button>
          ))}
        </div>
      </div>
    </li>
  )
}

const FILTERS: Array<{ filter: PreviewFilter; label: string }> = [
  { filter: 'all', label: 'all' },
  { filter: 'create', label: 'create' },
  { filter: 'attach', label: 'attach' },
  { filter: 'decide', label: 'needs a decision' },
  { filter: 'noland', label: 'will not land' },
]

export type LedgerItem =
  | { kind: 'row'; row: PreviewRow }
  | { kind: 'collision'; rows: Array<PreviewRow> }
  | { kind: 'also'; carrier: number; entry: ImportAlsoCreate }

/**
 * Ledger items in sheet order, a collision drawn once — as a block, where
 * its lowest drawn row falls — with every row of it, drawn or not. A row's
 * secondary creates follow it; under the create filter a carrier
 * that does not itself create is left out and its creates still drawn.
 */
export function ledgerItems(view: ImportPreviewView): Array<LedgerItem> {
  const byNum = new Map<number, PreviewRow>()
  for (const r of [...view.rows, ...view.collisionRows]) byNum.set(r.rowNum, r)
  const seen = new Set<number>()
  const out: Array<LedgerItem> = []
  const alsos = (rows: ReadonlyArray<PreviewRow>) => {
    for (const r of rows)
      for (const entry of r.plan.alsoCreates ?? [])
        out.push({ kind: 'also', carrier: r.rowNum, entry })
  }
  for (const row of view.rows) {
    if (seen.has(row.rowNum)) continue
    const others = row.plan.collidesWith
    if (!others) {
      if (view.filter !== 'create' || row.plan.verdict === 'create')
        out.push({ kind: 'row', row })
      alsos([row])
      continue
    }
    const members = [row.rowNum, ...others]
      .sort((a, b) => a - b)
      .flatMap((n) => {
        const r = byNum.get(n)
        return r ? [r] : []
      })
    for (const m of members) seen.add(m.rowNum)
    out.push({ kind: 'collision', rows: members })
    alsos(members)
  }
  return out
}

function itemKey(item: LedgerItem): string {
  switch (item.kind) {
    case 'row':
      return `r${item.row.rowNum}`
    case 'collision':
      return `c${item.rows[0].rowNum}`
    case 'also':
      return `a${item.carrier}:${item.entry.key}`
  }
}

export function PreviewLedger({
  view,
  batchId,
  disabled,
  onDecide,
  onOverrule,
}: {
  view: ImportPreviewView
  batchId: string
  disabled: boolean
  onDecide: (rowNum: number, decision: CollisionDecision) => void
  onOverrule: Overrule
}) {
  const more = view.matching - view.rows.length
  return (
    <section className="flex flex-col">
      <div className="flex h-8 items-center gap-3 border-b border-hairline px-2 field-label text-graphite">
        <span className="w-9 shrink-0 text-right">{HEAD[0]}</span>
        <span className="w-50 shrink-0">{HEAD[1]}</span>
        <span className="w-22 shrink-0">{HEAD[2]}</span>
        <span className="min-w-0 flex-1">{HEAD[3]}</span>
        <span className="w-32 shrink-0 text-right">{HEAD[4]}</span>
        <span className="w-56 shrink-0 text-right">{HEAD[5]}</span>
      </div>
      <ol aria-label="Preview rows">
        {ledgerItems(view).map((item) =>
          item.kind === 'row' ? (
            <Row
              key={itemKey(item)}
              view={view}
              row={item.row}
              disabled={disabled}
              onOverrule={onOverrule}
            />
          ) : item.kind === 'also' ? (
            <AlsoRow
              key={itemKey(item)}
              view={view}
              carrier={item.carrier}
              entry={item.entry}
            />
          ) : (
            <CollisionBlock
              key={itemKey(item)}
              view={view}
              rows={item.rows}
              disabled={disabled}
              onDecide={onDecide}
            />
          ),
        )}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-3 pt-3 mono text-micro text-graphite">
        <span className="flex flex-wrap items-center gap-x-1.5">
          {more > 0 ? (
            <span className="tabular">
              + {more.toLocaleString('en-US')} more rows ·
            </span>
          ) : null}
          <span>filter:</span>
          {FILTERS.map((f, i) => (
            <span key={f.filter} className="flex items-center gap-x-1.5">
              <Link
                to="/import/$batchId"
                params={{ batchId }}
                search={{ show: f.filter }}
                aria-current={view.filter === f.filter ? 'page' : undefined}
                className={cn(
                  'focus-ring hover:text-foreground',
                  view.filter === f.filter && 'text-foreground underline',
                )}
              >
                {f.label}
              </Link>
              {i < FILTERS.length - 1 ? <span>·</span> : null}
            </span>
          ))}
        </span>
        <span>one batch · a re-run writes nothing</span>
      </div>
    </section>
  )
}
