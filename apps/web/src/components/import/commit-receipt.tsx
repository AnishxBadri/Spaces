import { Link, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '#/components/page-header'
import { ReadoutStrip, countReadout } from '#/components/record/record-parts'
import { BADGE } from '#/components/import/preview-ledger'
import { Badge } from '#/components/ui/badge'
import { Button } from '#/components/ui/button'
import { formatWhen } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { cn } from '#/lib/utils'
import { heldDecisions, useHeldDecisions } from '#/lib/held-decisions'
import { placeImportCompanies, removeImportFilings } from '#/lib/server-fns'
import type { ImportPlacement, ImportPlacementPressed } from '#/lib/server-fns'
import { missingRateLine } from '@spaces/core/import/ledger-commit'
import type { CommitCounts } from '@spaces/core/import/commit'
import type {
  ImportReceiptView,
  ReceiptFilter,
  ReceiptRow,
} from '#/lib/import/commit'
import type {
  LedgerReceipt,
  LedgerReceiptCounts,
} from '#/lib/import/ledger-commit'
import type { ReceiptSpace } from '#/lib/import/filings'

/**
 * The commit step: the batch page is the receipt. A
 * ledger of a stream, copied from the preview it follows — the same header,
 * the same strip anatomy, the same 40px rows on rules — with one lane added
 * that each row gains as the job passes it: the outcome, in mono, linking to
 * the record it wrote. Never a spinner: the strip's REMAINING counts down
 * and the rows fill.
 *
 * A ledger batch draws the same page: its strip reads what landed
 * — HOLDINGS · INVESTMENTS · ROUNDS · MARKS · FAILED · REMAINING — and a
 * row's outcome is the events it appended, linking to the holding.
 */

/** The page title: `46 written · 0 attached · 1 failed.`, or where a run is. */
export function receiptSentence(
  counts: CommitCounts,
  running: boolean,
): string {
  const parts = [
    `${counts.written.toLocaleString('en-US')} written`,
    `${counts.attached.toLocaleString('en-US')} attached`,
  ]
  if (counts.failed > 0)
    parts.push(`${counts.failed.toLocaleString('en-US')} failed`)
  if (running && counts.remaining > 0)
    parts.push(`${counts.remaining.toLocaleString('en-US')} to go`)
  return `${parts.join(' · ')}.`
}

const plural = (n: number, one: string) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`

/**
 * A ledger receipt's title: `10 holdings · 11 investments · 8
 * rounds · 7 marks · 1 failed.` — what landed, then where a run is.
 */
export function ledgerReceiptSentence(
  ledger: LedgerReceiptCounts,
  counts: CommitCounts,
  running: boolean,
): string {
  const parts = [
    plural(ledger.holdings, 'holding'),
    plural(ledger.investments, 'investment'),
    plural(ledger.rounds, 'round'),
    plural(ledger.marks, 'mark'),
  ]
  if (ledger.distributions > 0)
    parts.push(plural(ledger.distributions, 'distribution'))
  if (counts.failed > 0)
    parts.push(`${counts.failed.toLocaleString('en-US')} failed`)
  if (running && counts.remaining > 0)
    parts.push(`${counts.remaining.toLocaleString('en-US')} to go`)
  return `${parts.join(' · ')}.`
}

function seconds(ms: number): string {
  return ms < 10_000
    ? `${(ms / 1000).toFixed(1)} s`
    : `${Math.round(ms / 1000)} s`
}

/**
 * Where the receipt's primary goes: the list the batch wrote into, or the
 * portfolio for a ledger batch.
 */
export function receiptDestination(view: ImportReceiptView): {
  to: string
  label: string
} {
  if (view.ledger) return { to: '/portfolio', label: 'Open portfolio' }
  const label = `Open ${view.object.plural.toLowerCase()}`
  switch (view.object.kind) {
    case 'company':
      return { to: '/companies', label }
    case 'person':
      return { to: '/people', label }
    case 'deal':
      return { to: '/deals', label }
    default:
      return view.object.slug === null
        ? { to: '/companies', label: 'Open companies' }
        : { to: `/o/${view.object.slug}`, label }
  }
}

/**
 * The receipt's head: `[Retry failed rows]` while a row failed, then the
 * list the batch wrote into. A voided ledger batch re-runs from its void
 * line (`VoidLine`), never from here.
 */
export function ReceiptHeader({
  view,
  filename,
  onRetry,
  pending,
}: {
  view: ImportReceiptView
  filename: string
  onRetry: () => void
  pending: 'commit' | 'retry' | null
}) {
  const last = view.lastRun
  const idle = !view.running
  const open = receiptDestination(view)
  return (
    <PageHeader
      eyebrow={view.ledger ? 'Import · Ledger' : 'Import · Records'}
      title={
        view.ledger
          ? ledgerReceiptSentence(view.ledger.counts, view.counts, view.running)
          : receiptSentence(view.counts, view.running)
      }
      description={
        <span className="tabular">
          {filename}
          {view.running
            ? ' · committing'
            : last?.line
              ? ` · last run ${last.line}${last.durationMs !== null ? ` · ${seconds(last.durationMs)}` : ''}`
              : ''}
        </span>
      }
      action={
        <>
          {view.counts.failed > 0 ? (
            <Button
              variant="outline"
              disabled={!idle}
              pending={pending === 'retry'}
              onClick={onRetry}
            >
              Retry failed rows
            </Button>
          ) : null}
          <Button asChild>
            <Link to={open.to}>{open.label}</Link>
          </Button>
        </>
      }
    />
  )
}

export function ReceiptStrip({
  counts,
  batchId,
  ledger = null,
}: {
  counts: CommitCounts
  batchId: string
  /** A ledger batch's strip reads what landed. */
  ledger?: LedgerReceiptCounts | null
}) {
  const failed = {
    label: 'Failed',
    value: counts.failed,
    tone: 'bad' as const,
    to: `/import/${batchId}`,
    search: { outcome: 'failed' },
  }
  const remaining = { label: 'Remaining', value: counts.remaining }
  return (
    <ReadoutStrip
      className="border-b border-rule px-(--inset)"
      readouts={(ledger
        ? [
            { label: 'Holdings', value: ledger.holdings },
            { label: 'Investments', value: ledger.investments },
            { label: 'Rounds', value: ledger.rounds },
            { label: 'Marks', value: ledger.marks },
            ...(ledger.distributions > 0
              ? [{ label: 'Distributions', value: ledger.distributions }]
              : []),
            failed,
            remaining,
          ]
        : [
            { label: 'Written', value: counts.written },
            { label: 'Attached', value: counts.attached },
            failed,
            remaining,
          ]
      ).map(countReadout)}
    />
  )
}

/**
 * The ledger receipt's commentary, one mono line per section: the
 * FX rates the committed events still need, linked where `/today` links, and
 * what a batch void reaches — never a round.
 */
export function MissingRateLine({ ledger }: { ledger: LedgerReceipt }) {
  if (ledger.missingRates.length === 0) return null
  return (
    <p className="flex flex-wrap items-center gap-x-2 px-(--inset) mono text-micro text-warning">
      <span className="tabular">{missingRateLine(ledger.missingRates)}</span>
      <Link
        to="/settings/currency"
        className="focus-ring text-primary hover:underline"
      >
        add FX rate ›
      </Link>
    </p>
  )
}

/**
 * The void line, with `void batch ›` while something is left to void. Once
 * the batch is voided the header's `Commit again` moves here as a quiet
 * `Re-import ›` — the same commit, confirmed first.
 */
export function VoidLine({
  ledger,
  onVoid,
  voiding,
  onReimport,
  reimporting = false,
}: {
  ledger: LedgerReceipt
  onVoid: () => void
  voiding: boolean
  onReimport: () => void
  reimporting?: boolean
}) {
  if (ledger.voidLine === null) return null
  return (
    <div className="flex flex-col gap-1 pb-2 mono text-micro text-graphite">
      <p className="flex flex-wrap items-center gap-x-2">
        <span className="tabular">{ledger.voidLine}</span>
        {ledger.voidable ? (
          <button
            type="button"
            disabled={voiding}
            onClick={onVoid}
            className="focus-ring text-destructive hover:underline disabled:opacity-50"
          >
            void batch ›
          </button>
        ) : null}
      </p>
      {ledger.voided ? (
        <p>
          <button
            type="button"
            disabled={reimporting}
            onClick={onReimport}
            className="focus-ring hover:text-foreground hover:underline disabled:opacity-50"
          >
            Re-import ›
          </button>
        </p>
      ) : null}
    </div>
  )
}

const removalKey = (batchId: string, spaceId: string) =>
  `import-filings:${batchId}:${spaceId}`

/**
 * Each space the batch filed into, with how many, how many its placement
 * run placed there, and `Remove these filings` while any are still there.
 * The removal is held behind the Undo toast; while it waits, the line
 * already reads removed.
 */
export function ReceiptSpaces({
  spaces,
  batchId,
  running,
}: {
  spaces: Array<ReceiptSpace>
  batchId: string
  running: boolean
}) {
  const held = useHeldDecisions()
  if (spaces.length === 0) return null
  const remove = (s: ReceiptSpace) =>
    heldDecisions.hold(removalKey(batchId, s.id), {
      decision: { verb: 'remove-import-filings', batchId, spaceId: s.id },
      label: `Removed ${plural(s.standing + s.placed, 'filing')} from ${s.name}`,
      commit: () => removeImportFilings({ data: { batchId, spaceId: s.id } }),
    })
  return (
    <ul
      aria-label="Spaces filed"
      className="flex flex-col gap-1 px-(--inset) mono text-micro text-graphite"
    >
      {spaces.map((s) => {
        const removing = held.has(removalKey(batchId, s.id))
        return (
          <li key={s.id} className="flex flex-wrap items-center gap-x-2">
            <span className="tabular">
              {s.name}
              {s.count > 0 ? ` · ${s.count.toLocaleString('en-US')} filed` : ''}
              {s.placed > 0
                ? ` · ${s.placed.toLocaleString('en-US')} placed`
                : ''}
            </span>
            {removing || s.standing + s.placed === 0 ? (
              <span>· removed</span>
            ) : running ? null : (
              <button
                type="button"
                onClick={() => remove(s)}
                className="focus-ring text-destructive hover:underline"
              >
                Remove these filings
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

const companies = (n: number) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? 'company' : 'companies'}`

/** The press's toast: `Placing 1,380 companies · 32 skipped`. */
function placementToast(
  pressed: Extract<ImportPlacementPressed, { status: 'queued' }>,
): string {
  return [
    `Placing ${companies(pressed.queued)}`,
    ...(pressed.skipped > 0
      ? [`${pressed.skipped.toLocaleString('en-US')} skipped`]
      : []),
    ...(pressed.running > 0
      ? [`${pressed.running.toLocaleString('en-US')} already running`]
      : []),
  ].join(' · ')
}

/** Each count of the placement line, with the receipt filter it opens. */
const PLACED_PARTS = [
  { outcome: 'placed', words: 'placed', of: (p: ImportPlacement) => p.placed },
  {
    outcome: 'no_match',
    words: 'fit no space',
    of: (p: ImportPlacement) => p.noMatch,
  },
  {
    outcome: 'no_material',
    words: 'had nothing to read',
    of: (p: ImportPlacement) => p.noMaterial,
  },
] as const

/**
 * The companies the batch brought that no mapped label filed: `Place n
 * companies` with the calls it will make while some are left, and once
 * pressed `n placed · n fit no space · n had nothing to read`, each opening
 * its rows. Nothing runs until it is pressed; once pressed the offer waits
 * for the next read of the report.
 */
export function ReceiptPlacement({
  placement,
  batchId,
}: {
  placement: ImportPlacement | null
  batchId: string
}) {
  const router = useRouter()
  const [pressed, setPressed] = useState(false)
  if (placement === null) return null
  const sent =
    placement.placed +
    placement.noMatch +
    placement.noMaterial +
    placement.placing

  async function press() {
    setPressed(true)
    try {
      const out = await placeImportCompanies({ data: { batchId } })
      if (out.status === 'queued') toast(placementToast(out))
      else {
        setPressed(false)
        toast.error(
          out.status === 'refused'
            ? out.message
            : 'The worker queue is unreachable; try again shortly',
        )
      }
    } catch (err) {
      setPressed(false)
      toast.error(
        err instanceof Error ? err.message : 'Could not place the companies',
      )
    }
    await router.invalidate()
  }

  return (
    <p className="flex flex-wrap items-center gap-x-2 px-(--inset) mono text-micro text-graphite">
      {sent > 0 ? (
        <span className="tabular flex flex-wrap items-center gap-x-1.5">
          {PLACED_PARTS.map((part, i) => (
            <span key={part.outcome} className="flex items-center gap-x-1.5">
              <Link
                to="/import/$batchId"
                params={{ batchId }}
                search={{ outcome: part.outcome }}
                className="focus-ring hover:text-foreground hover:underline"
              >
                {part.of(placement).toLocaleString('en-US')} {part.words}
              </Link>
              {i < PLACED_PARTS.length - 1 ? <span>·</span> : null}
            </span>
          ))}
          {placement.placing > 0 ? (
            <span>· {placement.placing.toLocaleString('en-US')} placing</span>
          ) : null}
        </span>
      ) : null}
      {placement.left > 0 ? (
        <button
          type="button"
          disabled={pressed}
          onClick={() => void press()}
          className="focus-ring hover:text-foreground hover:underline disabled:opacity-50"
        >
          Place {companies(placement.left)} · {callsWords(placement.calls)}
        </button>
      ) : null}
    </p>
  )
}

/** The estimate beside the offer: `about 40 calls`, or none to make. */
const callsWords = (n: number) =>
  n === 0
    ? 'no calls'
    : `about ${n.toLocaleString('en-US')} ${n === 1 ? 'call' : 'calls'}`

/** The outcome lane: what the job did with the row, linking what it wrote. */
export function OutcomeLane({ row }: { row: ReceiptRow }): ReactNode {
  const o = row.outcome
  const link = (label: string) => {
    const href = row.record?.href ?? null
    if (href === null) return label
    return (
      <Link
        to={href}
        title={row.record?.name}
        className="focus-ring text-foreground hover:underline"
      >
        {label}
      </Link>
    )
  }
  switch (o.kind) {
    case 'created':
      return link('created ›')
    case 'attached':
      return link('attached ›')
    case 'appended':
      return link(`${o.parts.join(' · ')} ›`)
    case 'folded':
      return o.entityId === null
        ? `into row ${o.into}`
        : link(`into row ${o.into} ›`)
    case 'failed':
      return <span className="text-destructive">failed · {o.reason}</span>
    case 'skipped':
      return `skipped · ${o.reason}`
    case 'pending':
      return '—'
  }
}

const HEAD = ['Row', 'Name', 'Verdict', 'Record', 'Outcome']

function Row({ row }: { row: ReceiptRow }) {
  const badge = BADGE[row.verdict]
  return (
    <li
      className={cn(
        'flex h-10 items-center gap-3 border-b border-rule px-2',
        row.outcome.kind === 'failed' && 'bg-[var(--badge-rose)]',
      )}
    >
      <span className="tabular w-9 shrink-0 text-right mono text-micro text-graphite">
        {row.rowNum}
      </span>
      <span className="w-50 shrink-0 truncate text-ui" title={row.name ?? ''}>
        {row.name ?? <span className="text-graphite">—</span>}
      </span>
      <span className="flex w-22 shrink-0">
        <Badge option={{ color: badge.color }} index={0}>
          {badge.label}
        </Badge>
      </span>
      <span
        className="min-w-0 flex-1 truncate text-ui text-graphite"
        title={row.record?.name ?? ''}
      >
        {row.record?.name ?? ''}
      </span>
      <span
        className="w-72 shrink-0 truncate text-right mono text-micro text-graphite"
        title={
          row.outcome.kind === 'failed'
            ? row.outcome.reason
            : row.outcome.kind === 'appended'
              ? row.outcome.parts.join(' · ')
              : undefined
        }
      >
        <OutcomeLane row={row} />
      </span>
    </li>
  )
}

const FILTERS: Array<{ filter: ReceiptFilter; label: string }> = [
  { filter: 'all', label: 'all' },
  { filter: 'failed', label: 'failed' },
]

export function ReceiptLedger({
  view,
  batchId,
}: {
  view: ImportReceiptView
  batchId: string
}) {
  const { now } = useClock()
  const more = view.matching - view.rows.length
  return (
    <section className="flex flex-col">
      <div className="flex h-8 items-center gap-3 border-b border-hairline px-2 field-label text-graphite">
        <span className="w-9 shrink-0 text-right">{HEAD[0]}</span>
        <span className="w-50 shrink-0">{HEAD[1]}</span>
        <span className="w-22 shrink-0">{HEAD[2]}</span>
        <span className="min-w-0 flex-1">{HEAD[3]}</span>
        <span className="w-72 shrink-0 text-right">{HEAD[4]}</span>
      </div>
      <ol aria-label="Committed rows">
        {view.rows.map((row) => (
          <Row key={row.rowNum} row={row} />
        ))}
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
                search={{ outcome: f.filter }}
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
        <span className="tabular">
          {view.running
            ? 'live · every 1.5 s'
            : view.committedAt
              ? `committed ${formatWhen(view.committedAt, now)}`
              : 'stopped'}
        </span>
      </div>
    </section>
  )
}
