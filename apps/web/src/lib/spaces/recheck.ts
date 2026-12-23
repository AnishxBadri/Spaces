import { ref } from '@spaces/core/context/ref'
import { rejectionStands } from './rejection'
import type { CriteriaLineDates } from './rejection'

/**
 * Who a space's re-check would ask, pure so the offer, the press and the run
 * agree on one count. A record is asked when it was once turned down for
 * the space and nothing keeps it from being proposed again:
 * - every rejection of it for the space was made against criteria that no
 *   longer stand (`rejectionStands`), and it has no open or accepted
 *   proposal for the space, nor a filing in it;
 * - no finished re-check has asked it since the criteria last changed. A
 *   step that skipped it (a sensitive record on a cloud route) did not ask.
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

/**
 * The records a finished re-check asked against the live criteria: a run
 * started after the last change, each step naming the live line (or, with
 * no live line, any step of such a run).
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

/** The records a press would ask, in the order their proposals came. */
export function recheckCandidates(input: {
  proposals: ReadonlyArray<RecheckProposal>
  lines: ReadonlyArray<CriteriaLine>
  carried: ReadonlySet<string>
  runs: ReadonlyArray<RecheckRunRead>
}): Array<string> {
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
  return [...rejected].filter(
    (id) => !blocked.has(id) && !input.carried.has(id) && !asked.has(id),
  )
}

/** `Re-check 1 company`, `Re-check 3 companies`. */
export const companiesWord = (n: number): string =>
  `${String(n)} compan${n === 1 ? 'y' : 'ies'}`
