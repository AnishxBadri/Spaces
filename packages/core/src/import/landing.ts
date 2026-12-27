import type { RowPlan } from '@spaces/db/schema/import'

const writes = (plan: RowPlan): boolean =>
  plan.verdict === 'attach' || plan.verdict === 'create'

/**
 * The row whose write carries each row: a landing row (attach or create)
 * carries itself, a merged row the landing row its `mergedInto` chain ends
 * on. A chain can be longer than one hop: a decided collision merges its
 * losing row into the kept one while rows that had merged into the loser
 * still name it. A row whose chain is broken, cycles or ends anywhere but a
 * landing row is absent, because nothing writes it. The commit's folds and
 * the preview's counts both read this, so they cannot disagree.
 */
export function resolveLanding(
  rows: ReadonlyArray<{ rowNum: number; plan: RowPlan }>,
): Map<number, number> {
  const byNum = new Map(rows.map((r) => [r.rowNum, r.plan]))
  const out = new Map<number, number>()
  for (const { rowNum, plan } of rows) {
    if (writes(plan)) {
      out.set(rowNum, rowNum)
      continue
    }
    const seen = new Set<number>([rowNum])
    let at = plan
    while (at.verdict === 'merged' && at.mergedInto !== undefined) {
      const into = at.mergedInto
      const next = byNum.get(into)
      if (next === undefined || seen.has(into)) break
      if (writes(next)) {
        out.set(rowNum, into)
        break
      }
      seen.add(into)
      at = next
    }
  }
  return out
}
