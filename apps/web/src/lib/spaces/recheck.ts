import { ref } from '@spaces/core/context/ref'
import { rejectionStands } from '@spaces/core/standing/rejection'
import type { CriteriaLineDates } from '@spaces/core/standing/rejection'

/**
 * Who a space's re-check would ask, pure so the offer, the press and the run
 * agree on one count. Three questions, each record asked at most once:
 * - `now`, of a record once turned down for the space: every rejection of
 *   it was made against criteria that no longer stand (`rejectionStands`),
 *   and it has no open or accepted proposal for the space, nor a filing in it.
 * - `near`, of a company the shortlist puts near the space that is not
 *   filed in it, while the space has live criteria, unless an open or
 *   accepted proposal, or a standing rejection, already answers it.
 * - `still`, of a company filed directly in the space, by any source, while
 *   the space has live criteria: it has no open removal from the space, and
 *   no `Keep` that still stands.
 * - Whichever the question, no finished re-check has asked the record
 *   against the live criteria. A step that skipped it (a sensitive record on
 *   a cloud route) did not ask. An accepted removal blocks nothing: a
 *   company filed again is asked again once the criteria next change.
 */

export type CriteriaLine = CriteriaLineDates & { id: string }

/** When the space's criteria last changed: the latest start or end of a line. */
export function criteriaChangedAt(
  lines: ReadonlyArray<CriteriaLineDates>,
): Date | null {
  let at: Date | null = null
  for (const l of lines)
    for (const d of [l.createdAt, l.endedAt])
      if (d !== null && (at === null || d > at)) at = d
  return at
}

/** The space's live criteria line, or null when it has none. */
export const liveLine = (
  lines: ReadonlyArray<CriteriaLine>,
): CriteriaLine | null => lines.find((l) => l.endedAt === null) ?? null

export type RecheckProposal = {
  entityId: string
  status: 'open' | 'accepted' | 'rejected'
  decidedAt: Date | null
}

/** A settled re-check run of the space, as far as the count reads it. */
export type RecheckRunRead = {
  startedAt: Date
  steps: ReadonlyArray<{
    subject?: string | undefined
    skipped?: string | undefined
    input_refs: ReadonlyArray<string>
  }>
}

/** What a re-check asks of a record: turned down, near the space, or filed in it. */
export type RecheckQuestion = 'now' | 'near' | 'still'

/** One record a press would ask, and which question. */
export type RecheckAsk = { entityId: string; question: RecheckQuestion }

/**
 * The records a finished re-check asked against the live criteria, whatever
 * the question: a run started after the last change, each step naming the
 * live line (or, with no live line, any step of such a run).
 */
export function askedAgainstLive(
  lines: ReadonlyArray<CriteriaLine>,
  runs: ReadonlyArray<RecheckRunRead>,
): Set<string> {
  const changedAt = criteriaChangedAt(lines)
  const live = liveLine(lines)
  const asked = new Set<string>()
  for (const run of runs) {
    if (changedAt !== null && run.startedAt < changedAt) continue
    for (const step of run.steps) {
      if (step.subject === undefined || step.skipped !== undefined) continue
      if (live !== null && !step.input_refs.includes(ref.line(live.id)))
        continue
      asked.add(step.subject)
    }
  }
  return asked
}

/**
 * The records a press would ask: the turned-down ones in the order their
 * proposals came, then the near ones nearest first, then the filed ones in
 * the order they were filed.
 * - `proposals`: the space's `space_tag` rows; `removals`: its `space_untag`
 *   rows, a `Keep` being a rejected one.
 * - `carried`: every record filed directly in the space; `filed`: the
 *   companies among them a re-check asks, oldest filing first.
 * - `near`: the companies the shortlist puts near the space, nearest first.
 */
export function recheckCandidates(input: {
  proposals: ReadonlyArray<RecheckProposal>
  removals: ReadonlyArray<RecheckProposal>
  lines: ReadonlyArray<CriteriaLine>
  carried: ReadonlySet<string>
  filed: ReadonlyArray<string>
  near: ReadonlyArray<string>
  runs: ReadonlyArray<RecheckRunRead>
}): Array<RecheckAsk> {
  const asked = askedAgainstLive(input.lines, input.runs)
  const rejected = new Set<string>()
  const blocked = new Set<string>()
  for (const p of input.proposals) {
    if (p.status !== 'rejected' || p.decidedAt === null) {
      blocked.add(p.entityId)
      continue
    }
    if (rejectionStands(p.decidedAt, input.lines)) blocked.add(p.entityId)
    else rejected.add(p.entityId)
  }
  const now = [...rejected].filter(
    (id) => !blocked.has(id) && !input.carried.has(id) && !asked.has(id),
  )

  const kept = new Set<string>()
  for (const r of input.removals) {
    if (r.status === 'open') kept.add(r.entityId)
    else if (
      r.status === 'rejected' &&
      r.decidedAt !== null &&
      rejectionStands(r.decidedAt, input.lines)
    )
      kept.add(r.entityId)
  }
  // With no live criteria there is nothing a filing could fail or a
  // neighbour meet, so a cleared space asks only the turned-down question.
  const live = liveLine(input.lines) !== null
  const taken = new Set(now)
  const near = live
    ? [...new Set(input.near)].filter(
        (id) =>
          !taken.has(id) &&
          !blocked.has(id) &&
          !input.carried.has(id) &&
          !asked.has(id),
      )
    : []
  const still = live
    ? [...new Set(input.filed)].filter((id) => !kept.has(id) && !asked.has(id))
    : []

  return [
    ...now.map((entityId): RecheckAsk => ({ entityId, question: 'now' })),
    ...near.map((entityId): RecheckAsk => ({ entityId, question: 'near' })),
    ...still.map((entityId): RecheckAsk => ({ entityId, question: 'still' })),
  ]
}

/** `Re-check 1 company`, `Re-check 3 companies`. */
export const companiesWord = (n: number): string =>
  `${String(n)} compan${n === 1 ? 'y' : 'ies'}`

/** What a finished re-check did, as its toast counts it. */
export type RecheckTally = {
  /** Companies the app filed in the space. */
  added: number
  /** The app's own filings it took out. */
  removed: number
  /** Cards it left in Review: a pin questioned, or a record turned down. */
  proposed: number
  /** Sensitive records not sent to a cloud route. */
  skipped: number
}

/** `Re-check done · 2 added, 1 removed · 1 for you`. */
export function recheckDoneLine(t: RecheckTally): string {
  return [
    `Re-check done · ${String(t.added)} added, ${String(t.removed)} removed`,
    ...(t.proposed > 0 ? [`${String(t.proposed)} for you`] : []),
    ...(t.skipped > 0 ? [`${String(t.skipped)} sensitive skipped`] : []),
  ].join(' · ')
}
