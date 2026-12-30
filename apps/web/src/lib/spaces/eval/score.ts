/**
 * The placement eval's arithmetic and its report, apart from any read: how
 * often the app's shortlist and decision agree with the filings people
 * made (the pins).
 * - Shortlist recall: of the pins, how many name a space among the
 *   candidates the decision was asked over.
 * - Agreement: of the pins, how many the app would also place; and of what
 *   the app would place (`does` or `adjacent`, each a row the chain writes),
 *   how many are pins. A space counts only as itself, never as its parent.
 * - Each again per root space, a pin and a placement counted under the root
 *   above its space.
 */

export type Strength = 'does' | 'adjacent'

/** One company the eval read, and what came of it. */
export type CompanyResult =
  | {
      kind: 'asked'
      companyId: string
      name: string
      /** The live spaces a person filed it in. */
      pins: ReadonlyArray<string>
      /** The spaces the decision was asked over. */
      candidates: ReadonlyArray<string>
      /** The spaces the app would place it in. */
      placed: ReadonlyArray<{ spaceId: string; strength: Strength }>
    }
  | { kind: 'nothing_to_read'; companyId: string; name: string }
  | {
      kind: 'not_asked'
      companyId: string
      name: string
      /** Why: sensitive material on a cloud model, or the call failed. */
      why: string
    }

export type EvalUsage = {
  calls: number
  tokensIn: number
  tokensOut: number
  tokensCached: number
}

export type EvalSpace = { name: string; rootId: string }

export type EvalReport = {
  results: ReadonlyArray<CompanyResult>
  /** Every live space by id, with its root's id. */
  spaces: ReadonlyMap<string, EvalSpace>
  usage: EvalUsage
}

export type Ratio = { hit: number; of: number }

export type Score = {
  recall: Ratio
  pinsPlaced: Ratio
  placementsPinned: Ratio
}

const emptyScore = (): Score => ({
  recall: { hit: 0, of: 0 },
  pinsPlaced: { hit: 0, of: 0 },
  placementsPinned: { hit: 0, of: 0 },
})

/** Code-unit order, never a collation: the report must not move with a locale. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The scores over every asked company, and per root space (most pins first). */
export function scoreOf(
  results: ReadonlyArray<CompanyResult>,
  rootOf: (spaceId: string) => string | null,
): { all: Score; byRoot: Array<{ rootId: string; score: Score }> } {
  const all = emptyScore()
  const roots = new Map<string, Score>()
  const under = (spaceId: string): Array<Score> => {
    const root = rootOf(spaceId)
    if (root === null) return [all]
    const score = roots.get(root) ?? emptyScore()
    roots.set(root, score)
    return [all, score]
  }
  for (const r of results) {
    if (r.kind !== 'asked') continue
    const candidates = new Set(r.candidates)
    const placed = new Set(r.placed.map((p) => p.spaceId))
    const pins = new Set(r.pins)
    for (const pin of pins)
      for (const s of under(pin)) {
        s.recall.of += 1
        s.pinsPlaced.of += 1
        if (candidates.has(pin)) s.recall.hit += 1
        if (placed.has(pin)) s.pinsPlaced.hit += 1
      }
    for (const spaceId of placed)
      for (const s of under(spaceId)) {
        s.placementsPinned.of += 1
        if (pins.has(spaceId)) s.placementsPinned.hit += 1
      }
  }
  const byRoot = [...roots.entries()]
    .map(([rootId, score]) => ({ rootId, score }))
    .sort(
      (a, b) =>
        b.score.recall.of - a.score.recall.of || byCodeUnit(a.rootId, b.rootId),
    )
  return { all, byRoot }
}

/** `2/3 (67%)`, or `0/0` when there is nothing to count. */
export function ratioText(r: Ratio): string {
  const base = `${String(r.hit)}/${String(r.of)}`
  return r.of === 0
    ? base
    : `${base} (${String(Math.round((100 * r.hit) / r.of))}%)`
}

const scoreText = (s: Score) =>
  `recall ${ratioText(s.recall)} · pins placed ${ratioText(s.pinsPlaced)} · placements pinned ${ratioText(s.placementsPinned)}`

/** The heading line: what was read and what was asked. */
export type ReportHeading = { database: string; model: string }

/**
 * Every line the eval prints. Quiet, no company or space is named: the
 * per-company lines are left out and each root is numbered instead.
 */
export function reportLines(
  report: EvalReport,
  opts: { quiet: boolean; heading: ReportHeading },
): Array<string> {
  const { results, spaces, usage } = report
  const nameOf = (id: string) => spaces.get(id)?.name ?? 'a space'
  const list = (ids: ReadonlyArray<string>) =>
    ids.length === 0 ? 'none' : ids.map(nameOf).join(', ')
  const lines = [
    `${String(results.length)} compan${results.length === 1 ? 'y' : 'ies'} with a pin on ${opts.heading.database}, asking ${opts.heading.model}; read-only, nothing written`,
  ]
  if (!opts.quiet)
    for (const r of results)
      switch (r.kind) {
        case 'asked':
          lines.push(
            `${r.name}: pinned ${list(r.pins)} · shortlisted ${list(r.candidates)} · would place ${
              r.placed.length === 0
                ? 'none'
                : r.placed
                    .map((p) => `${nameOf(p.spaceId)} (${p.strength})`)
                    .join(', ')
            }`,
          )
          break
        case 'nothing_to_read':
          lines.push(`${r.name}: nothing to read, skipped`)
          break
        case 'not_asked':
          lines.push(`${r.name}: not asked, ${r.why}`)
          break
      }
  const count = (kind: CompanyResult['kind']) =>
    String(results.filter((r) => r.kind === kind).length)
  const { all, byRoot } = scoreOf(
    results,
    (id) => spaces.get(id)?.rootId ?? null,
  )
  lines.push(
    `Companies: ${count('asked')} asked · ${count('nothing_to_read')} skipped for nothing to read · ${count('not_asked')} not asked`,
    `Shortlist recall: ${ratioText(all.recall)} of pins among the candidates`,
    `Agreement: ${ratioText(all.pinsPlaced)} of pins the app would place · ${ratioText(all.placementsPinned)} of its placements are pins`,
  )
  if (byRoot.length > 0) lines.push('By root space:')
  byRoot.forEach(({ rootId, score }, i) =>
    lines.push(
      `  ${opts.quiet ? `root ${String(i + 1)}` : nameOf(rootId)}: ${scoreText(score)}`,
    ),
  )
  lines.push(
    `Usage: ${String(usage.calls)} call${usage.calls === 1 ? '' : 's'} · ${String(usage.tokensIn)} tokens in (${String(usage.tokensCached)} cached) · ${String(usage.tokensOut)} out · no ai_usage row written`,
  )
  return lines
}
