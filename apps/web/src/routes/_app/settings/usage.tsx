import { Link, createFileRoute } from '@tanstack/react-router'
import { usageSearch } from '#/lib/route-search'
import { LimitsGroup } from '#/components/settings/caps-section'
import {
  SettingsColumns,
  SettingsGroup,
  SettingsSection,
} from '#/components/settings/settings-section'
import { RunLines } from '#/components/integrations/plugin-template'
import { ReadoutStrip } from '#/components/record/record-parts'
import type { RecordReadout } from '#/components/record/record-parts'
import { SUGGESTION_KIND_WORD } from '#/components/inbox/suggestion-card'
import { formatNumber, formatWhen } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import {
  getAiCaps,
  getAiRun,
  getAiUsage,
  getAiUsageToday,
  getIntegrationRuns,
} from '#/lib/server-fns'
import { recordPath } from '#/lib/record-path'
import { cn } from '#/lib/utils'

type UsageView = Awaited<ReturnType<typeof getAiUsage>>
type RunItem = UsageView['runs'][number]
type LoneCall = UsageView['loneCalls'][number]
type RunDetail = NonNullable<Awaited<ReturnType<typeof getAiRun>>>
type RunStep = RunDetail['steps'][number]

/**
 * Settings → AI → Usage & limits: one page — today's readouts, Limits, then
 * the run log.
 * - Every AI action is one `ai_run`, newest first; `?run=<id>` (which the
 *   inbox's "produced by this run" links to) opens its steps in order, refs
 *   resolved to names server-side. Calls no run owns list apart.
 * - `?integration=<id>` lists one plugin's job runs instead: a provider's
 *   In use tab sends its bundled uses' Runs › here.
 * - Not admin-only: the log writes nothing and is every member's provenance.
 *   A member reads Limits disabled; only an admin changes them.
 */
export const Route = createFileRoute('/_app/settings/usage')({
  validateSearch: usageSearch,
  loaderDeps: ({ search }) => ({
    run: search.run ?? null,
    integration: search.integration ?? null,
  }),
  loader: async ({ deps }) => {
    const [usage, run, caps, today, plugin] = await Promise.all([
      getAiUsage(),
      deps.run === null
        ? Promise.resolve(null)
        : getAiRun({ data: { runId: deps.run } }),
      getAiCaps(),
      getAiUsageToday(),
      deps.integration === null
        ? Promise.resolve(null)
        : getIntegrationRuns({ data: { id: deps.integration } }),
    ])
    return { usage, run, asked: deps.run, caps: { caps, today }, plugin }
  },
  component: UsageRoute,
})

/** An instant as the ledger prints it: `14:02` today, else `23 Sep`. */
function stamp(iso: string | null, now: string): string {
  return iso ? formatWhen(iso, now) : '—'
}

/**
 * `1,204 (800) / 312`: in, the part of it read from the prompt cache, out. A
 * side the provider did not report reads `—`; no cached count, no brackets.
 */
function tokens(
  tokensIn: number | null,
  tokensOut: number | null,
  tokensCached: number | null,
): string {
  if (tokensIn === null && tokensOut === null) return '—'
  const side = (n: number | null) => (n === null ? '—' : formatNumber(n))
  const cached = tokensCached === null ? '' : ` (${formatNumber(tokensCached)})`
  return `${side(tokensIn)}${cached} / ${side(tokensOut)}`
}

/** Cache reads as a whole percentage of the input that reported them; null with no input. */
function cachedShare(cached: {
  tokensIn: number
  tokensCached: number
}): number | null {
  if (cached.tokensIn <= 0) return null
  return Math.round((cached.tokensCached / cached.tokensIn) * 100)
}

function UsageRoute() {
  const { caps, usage, run, asked, plugin } = Route.useLoaderData()
  if (plugin !== null)
    return (
      <SettingsSection title="Usage & limits">
        <SettingsGroup
          title={`Runs · ${plugin.name}`}
          action={
            <Link
              to="/settings/usage"
              className="focus-ring rounded-md hover:text-foreground"
            >
              All usage ›
            </Link>
          }
        >
          <RunLines runs={plugin.runs} />
        </SettingsGroup>
      </SettingsSection>
    )
  return (
    <SettingsSection title="Usage & limits">
      <ReadoutStrip boxed readouts={usageReadouts(caps, usage.today)} />
      <LimitsGroup caps={caps.caps} />
      <RunLog usage={usage} run={run} asked={asked} />
    </SettingsSection>
  )
}

/** Tokens today against the daily limit, runs today, and what waits in Review. */
function usageReadouts(
  caps: {
    caps: Awaited<ReturnType<typeof getAiCaps>>
    today: Awaited<ReturnType<typeof getAiUsageToday>>
  },
  today: UsageView['today'],
): Array<RecordReadout> {
  const cap = caps.caps.dailyTokens
  const used = caps.today.used
  const share = today.cached === null ? null : cachedShare(today.cached)
  return [
    {
      label: 'Tokens today · resets 00:00 UTC',
      value: (
        <>
          {formatNumber(used, 0)}
          {cap === null ? null : (
            <span className="ml-1.5 text-label text-graphite">
              of {formatNumber(cap, 0)}
            </span>
          )}
          {share === null ? null : (
            <span className="ml-1.5 text-label text-graphite">
              Cached · {share}%
            </span>
          )}
        </>
      ),
      tone: cap !== null && used >= cap ? 'bad' : undefined,
    },
    { label: 'Runs today', value: formatNumber(today.runs, 0) },
    {
      label: 'Waiting in Review',
      value: formatNumber(today.waiting, 0),
      to: '/review',
    },
  ]
}

function RunLog({
  usage,
  run,
  asked,
}: {
  usage: UsageView
  run: RunDetail | null
  asked: string | null
}) {
  const spent = usage.runs.reduce(
    (sum, r) => sum + (r.tokensIn ?? 0) + (r.tokensOut ?? 0),
    0,
  )
  return (
    <>
      <SettingsGroup
        title="Runs"
        count={
          usage.runs.length === 0
            ? undefined
            : `${usage.runs.length} listed · ${formatNumber(spent)} tokens`
        }
      >
        <SettingsColumns>
          <span className="min-w-0 flex-1">Run</span>
          <span className="w-24 shrink-0">Who</span>
          <span className="w-24 shrink-0">At</span>
          <span className="w-40 shrink-0">Result</span>
          <span className="w-36 shrink-0 text-right">Tokens in / out</span>
        </SettingsColumns>
        {usage.runs.length === 0 ? (
          <p className="border-b border-rule px-(--inset) py-3 text-label text-graphite">
            No runs yet.
          </p>
        ) : (
          usage.runs.map((r) => (
            <RunRow key={r.id} run={r} open={r.id === asked} />
          ))
        )}
      </SettingsGroup>

      {asked === null ? null : run === null ? (
        <SettingsGroup label="Run">
          <p className="px-(--inset) py-3 text-label text-graphite">
            That run is not in the log.
          </p>
        </SettingsGroup>
      ) : (
        <RunPanel detail={run} />
      )}

      {usage.loneCalls.length === 0 ? null : (
        <LoneCalls calls={usage.loneCalls} />
      )}
    </>
  )
}

/** The Result lane: what the run left in Review, or why it stopped. */
function resultOf(run: RunItem): string {
  if (run.status === 'failed') return `failed · ${run.error ?? 'no reason'}`
  if (run.status === 'running') return 'running'
  const { open: waiting, accepted, rejected } = run.suggestions
  if (waiting + accepted + rejected === 0) return 'nothing proposed'
  return `${waiting} to Review · ${accepted} accepted`
}

function RunRow({ run, open }: { run: RunItem; open: boolean }) {
  const { now } = useClock()
  return (
    <Link
      to="/settings/usage"
      search={open ? {} : { run: run.id }}
      aria-current={open ? 'true' : undefined}
      className={cn(
        'focus-ring-inset flex min-h-12 items-center gap-3 border-b border-rule px-(--inset) py-1.5 hover:bg-bone',
        open && 'bg-bone',
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui font-medium">{run.task}</span>
        <span className="truncate mono text-micro text-graphite">
          {run.record === null ? '' : `on ${run.record.name} · `}
          {run.steps} step{run.steps === 1 ? '' : 's'}
        </span>
      </span>
      <span className="w-24 shrink-0 truncate text-label text-graphite">
        {run.who}
      </span>
      <span className="w-24 shrink-0 mono text-micro text-graphite">
        {stamp(run.startedAt, now)}
      </span>
      <span
        title={resultOf(run)}
        className={cn(
          'line-clamp-2 w-40 shrink-0 text-label',
          run.status === 'failed' ? 'text-destructive' : 'text-foreground',
        )}
      >
        {resultOf(run)}
      </span>
      <span className="w-36 shrink-0 numeric text-right text-micro">
        {tokens(run.tokensIn, run.tokensOut, run.tokensCached)}
      </span>
    </Link>
  )
}

/** One run opened: its readout, its steps in order, what it proposed. */
function RunPanel({ detail }: { detail: RunDetail }) {
  const { run } = detail
  const { now } = useClock()
  const href = run.record ? recordPath(run.record) : null
  return (
    <SettingsGroup label={`Run · ${run.task}`}>
      <div className="flex items-baseline justify-between gap-3 border-b border-rule px-(--inset) py-2">
        <div className="flex min-w-0 items-baseline gap-3">
          <h3 className="min-w-0 truncate text-title font-medium text-foreground">
            Run · {run.task}
          </h3>
          <span className="truncate mono text-micro text-graphite">
            {run.who} · {stamp(run.startedAt, now)}
            {run.finishedAt
              ? ` → ${stamp(run.finishedAt, now)}`
              : ' · unfinished'}
          </span>
        </div>
        <Link
          to="/settings/usage"
          search={{}}
          className="focus-ring shrink-0 mono text-micro text-graphite hover:text-foreground"
        >
          close
        </Link>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-rule px-(--inset) py-2 text-label">
        <span>
          <span className="text-graphite">Record </span>
          {run.record === null ? (
            '—'
          ) : href ? (
            <a href={href} className="focus-ring hover:underline">
              {run.record.name}
            </a>
          ) : (
            run.record.name
          )}
        </span>
        <span>
          <span className="text-graphite">Status </span>
          <span
            className={cn(
              run.status === 'failed' && 'text-destructive',
              run.status === 'running' && 'text-graphite',
            )}
          >
            {run.status}
          </span>
        </span>
        <span>
          <span className="text-graphite">Tokens </span>
          <span className="numeric">
            {tokens(run.tokensIn, run.tokensOut, run.tokensCached)}
          </span>
        </span>
        <span>
          <span className="text-graphite">Calls </span>
          <span className="numeric">{detail.calls}</span>
        </span>
      </div>
      {run.error === null ? null : (
        <p
          role="alert"
          className="border-b border-rule px-(--inset) py-2 text-label text-destructive"
        >
          {run.error}
        </p>
      )}
      {run.status === 'running' ? (
        <p className="border-b border-rule px-(--inset) py-2 text-label text-graphite">
          Still running — or its process stopped before it could finish, in
          which case it stays here as it was left.
        </p>
      ) : null}

      <div className="flex h-8 items-center gap-3 border-b border-rule px-(--inset) text-label text-graphite">
        <span className="w-6 shrink-0">#</span>
        <span className="w-20 shrink-0">Tool</span>
        <span className="w-40 shrink-0">Model</span>
        <span className="w-28 shrink-0 text-right">Tokens in / out</span>
        <span className="min-w-0 flex-1">Input refs → output ref</span>
      </div>
      {detail.steps.length === 0 ? (
        <p className="border-b border-rule px-(--inset) py-3 text-label text-graphite">
          No step finished.
        </p>
      ) : (
        detail.steps.map((step, i) => (
          <StepRow key={`${step.at}-${i}`} step={step} index={i + 1} />
        ))
      )}

      <div className="flex h-8 items-center gap-3 border-b border-rule px-(--inset) text-label text-graphite">
        <span className="min-w-0 flex-1">Suggestions it produced</span>
        <span className="w-20 shrink-0 text-right">Status</span>
      </div>
      {detail.suggestions.length === 0 ? (
        <p className="px-(--inset) py-3 text-label text-graphite">None.</p>
      ) : (
        detail.suggestions.map((s) => (
          <div
            key={s.id}
            className="flex h-9 items-center gap-3 border-b border-rule px-(--inset) last:border-b-0"
          >
            <span className="min-w-0 flex-1 truncate text-ui">
              {SUGGESTION_KIND_WORD[s.kind]}
              <span className="text-graphite"> on </span>
              {s.record.name}
            </span>
            <span
              className={cn(
                'w-20 shrink-0 text-right mono text-micro',
                s.status === 'open' ? 'text-foreground' : 'text-graphite',
              )}
            >
              {s.status}
            </span>
          </div>
        ))
      )}
    </SettingsGroup>
  )
}

/** A step's output, in words: the suggestion it wrote, or the ref it named. */
function outputLabel(output: RunStep['output']): string {
  if (output === null) return 'nothing proposed'
  switch (output.kind) {
    case 'suggestion':
      return `${SUGGESTION_KIND_WORD[output.suggestionKind]} on ${output.record} · ${output.status}`
    case 'ref':
      return output.resolved.label
    case 'missing':
      return 'no longer here'
  }
}

function StepRow({ step, index }: { step: RunStep; index: number }) {
  return (
    <div className="flex items-start gap-3 border-b border-rule px-(--inset) py-2">
      <span className="w-6 shrink-0 numeric text-micro text-graphite">
        {index}
      </span>
      <span className="w-20 shrink-0 mono text-micro">{step.tool}</span>
      <span className="flex w-40 shrink-0 flex-col">
        <span className="truncate mono text-micro">{step.model ?? '—'}</span>
        {step.cached ? (
          <span className="mono text-micro text-graphite">
            cached · no call
          </span>
        ) : null}
      </span>
      <span className="w-28 shrink-0 numeric text-right text-micro">
        {tokens(step.tokensIn, step.tokensOut, step.tokensCached)}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {step.inputs.length === 0 ? (
          <span className="mono text-micro text-graphite">no refs</span>
        ) : (
          step.inputs.map((r) => (
            <span
              key={r.ref}
              title={r.ref}
              className={cn(
                'max-w-full truncate border border-rule bg-paper px-1.5 py-0.5 mono text-micro text-graphite',
                r.missing && 'italic',
              )}
            >
              {r.label}
            </span>
          ))
        )}
        <span className="px-1 mono text-micro text-graphite">→</span>
        <span
          title={step.output?.ref}
          className={cn(
            'max-w-full truncate border border-rule px-1.5 py-0.5 mono text-micro',
            step.output === null
              ? 'bg-paper text-graphite'
              : 'bg-bone text-foreground',
          )}
        >
          {outputLabel(step.output)}
        </span>
      </div>
    </div>
  )
}

function LoneCalls({ calls }: { calls: ReadonlyArray<LoneCall> }) {
  const { now } = useClock()
  return (
    <SettingsGroup title="Other calls" count={String(calls.length)}>
      <SettingsColumns>
        <span className="w-20 shrink-0">Lane</span>
        <span className="min-w-0 flex-1">Provider · model</span>
        <span className="w-28 shrink-0">Who</span>
        <span className="w-36 shrink-0">At</span>
        <span className="w-28 shrink-0 text-right">Tokens in / out</span>
      </SettingsColumns>
      {calls.map((c) => (
        <div
          key={c.id}
          className="flex h-12 items-center gap-3 border-b border-rule px-(--inset)"
        >
          <span className="w-20 shrink-0 mono text-micro">{c.lane}</span>
          <span className="min-w-0 flex-1 truncate mono text-micro">
            {c.provider} · {c.model}
          </span>
          <span className="w-28 shrink-0 truncate text-label text-graphite">
            {c.who}
          </span>
          <span className="w-36 shrink-0 mono text-micro text-graphite">
            {stamp(c.at, now)}
          </span>
          <span className="w-28 shrink-0 numeric text-right text-micro">
            {tokens(c.tokensIn, c.tokensOut, c.tokensCached)}
          </span>
        </div>
      ))}
    </SettingsGroup>
  )
}
