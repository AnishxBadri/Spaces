import { ref } from '@spaces/core/context/ref'
import { rejectionStands } from '@spaces/core/standing/rejection'
import type { CriteriaLineDates } from '@spaces/core/standing/rejection'

/**
 * Who a space's re-check would ask, pure so the offer, the press and the run
 * agree on one count. Two questions, each company asked at most once:
 * - `now`, of a record once turned down for the space: every rejection of
 *   it was made against criteria that no longer stand (`rejectionStands`),
 *   and it has no open or accepted proposal for the space, nor a filing in it.
 * - `still`, of a company filed directly in the space, by any source, while
 *   the space has live criteria: it has no open removal from the space, and
 *   no `Keep` that still stands.
 * - Either way, no finished re-check has asked it that question against the
 *   live criteria. A step that skipped it (a sensitive record on a cloud
 *   route) did not ask. An accepted removal blocks nothing: a company filed
 *   again is asked again once the criteria next change.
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
    question?: 'still' | undefined
    input_refs: ReadonlyArray<string>
  }>
}

/** What a re-check asks of a record: belongs now, or still belongs. */
export type RecheckQuestion = 'now' | 'still'

/** One record a press would ask, and which question. */
export type RecheckAsk = { entityId: string; question: RecheckQuestion }

/**
 * The records a finished re-check asked `question` against the live
 * criteria: a run started after the last change, each step naming the live
 * line (or, with no live line, any step of such a run).
 */
export function askedAgainstLive(
  lines: ReadonlyArray<CriteriaLine>,
  runs: ReadonlyArray<RecheckRunRead>,
  question: RecheckQuestion = 'now',
): Set<string> {
  const changedAt = criteriaChangedAt(lines)
  const live = liveLine(lines)
  const asked = new Set<string>()
  for (const run of runs) {
    if (changedAt !== null && run.startedAt < changedAt) continue
    for (const step of run.steps) {
      if (step.subject === undefined || step.skipped !== undefined) continue
      if ((step.question ?? 'now') !== question) continue
      if (live !== null && !step.input_refs.includes(ref.line(live.id)))
        continue
      asked.add(step.subject)
    }
  }
  return asked
}

/**
 * The records a press would ask: the turned-down ones in the order their
 * proposals came, then the filed ones in the order they were filed.
 * - `proposals`: the space's `space_tag` rows; `removals`: its `space_untag`
 *   rows, a `Keep` being a rejected one.
 * - `carried`: every record filed directly in the space; `filed`: the
 *   companies among them a re-check asks, oldest filing first.
 */
export function recheckCandidates(input: {
  proposals: ReadonlyArray<RecheckProposal>
  removals: ReadonlyArray<RecheckProposal>
  lines: ReadonlyArray<CriteriaLine>
  carried: ReadonlySet<string>
  filed: ReadonlyArray<string>
  runs: ReadonlyArray<RecheckRunRead>
}): Array<RecheckAsk> {
  const askedNow = askedAgainstLive(input.lines, input.runs, 'now')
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
    (id) => !blocked.has(id) && !input.carried.has(id) && !askedNow.has(id),
  )

  const askedStill = askedAgainstLive(input.lines, input.runs, 'still')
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
  // With no live criteria there is nothing a filing could fail, so a
  // cleared space asks only the turned-down question.
  const still =
    liveLine(input.lines) === null
      ? []
      : [...new Set(input.filed)].filter(
          (id) => !kept.has(id) && !askedStill.has(id),
        )

  return [
    ...now.map((entityId): RecheckAsk => ({ entityId, question: 'now' })),
    ...still.map((entityId): RecheckAsk => ({ entityId, question: 'still' })),
  ]
}

/** `Re-check 1 company`, `Re-check 3 companies`. */
export const companiesWord = (n: number): string =>
  `${String(n)} compan${n === 1 ? 'y' : 'ies'}`
