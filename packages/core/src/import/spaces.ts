import { splitImportList } from '@spaces/sdk/import-grid'
import { slugifyAttributeName } from '../attributes/registry'
import type { ColumnTarget, Mapping, RowPlan } from '@spaces/db/schema/import'

/**
 * A `spaces` column: an old tool's sector or industry labels, filed as
 * spaces rather than read as a field. Pure — the caller hands over the live
 * spaces. The label map lives on the column's target; this module fills it,
 * reads a row through it and tallies what a batch will file.
 */

/** A live space as the label fit sees it. */
export type ImportSpace = { id: string; name: string; parentId: string | null }

/** Headers that arrive mapped to `Spaces` when the workspace has a space. */
const SPACES_HEADERS: ReadonlySet<string> = new Set([
  'sector',
  'sectors',
  'industry',
  'industries',
  'vertical',
  'category',
  'market',
  'space',
  'spaces',
])

export function isSpacesHeader(header: string): boolean {
  return SPACES_HEADERS.has(slugifyAttributeName(header))
}

/** A cell's labels, split as a multi-select cell splits, trimmed, blanks dropped. */
export function splitSpaceLabels(raw: string): Array<string> {
  return (
    splitImportList(raw) ??
    raw
      .split(/[,;]/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
  )
}

/** The label map's key for a label. */
export const labelKey = (label: string): string => label.trim().toLowerCase()

const PATH_SEPARATOR = /\s*[/›]\s*/

/** A path written with `/` or `›`, as lowercased names from the root. */
const pathKey = (parts: ReadonlyArray<string>): string =>
  parts.map((p) => p.trim().toLowerCase()).join('/')

/**
 * Each live space's lowercased name and full path. A space whose parent is
 * not among them (an archived branch never is) has no path.
 */
function spaceKeys(spaces: ReadonlyArray<ImportSpace>) {
  const byId = new Map(spaces.map((s) => [s.id, s]))
  const pathOf = (s: ImportSpace): Array<string> | null => {
    const names: Array<string> = []
    const seen = new Set<string>()
    let at: ImportSpace | undefined = s
    while (at) {
      if (seen.has(at.id)) return null
      seen.add(at.id)
      names.unshift(at.name)
      if (at.parentId === null) return names
      at = byId.get(at.parentId)
    }
    return null
  }
  return spaces.map((s) => {
    const path = pathOf(s)
    return {
      id: s.id,
      name: s.name.trim().toLowerCase(),
      path: path === null ? null : pathKey(path),
    }
  })
}

/**
 * The space a label names, or null: the one live space whose name or full
 * path it spells. A name two live spaces share names neither.
 */
function matchLabel(
  key: string,
  keys: ReturnType<typeof spaceKeys>,
): string | null {
  const path = pathKey(key.split(PATH_SEPARATOR))
  const hits = keys.filter((k) => k.name === key || k.path === path)
  return hits.length === 1 ? hits[0].id : null
}

/**
 * The label map for a column: every distinct label its cells hold, by
 * `labelKey`, to the one live space it names or to null.
 */
export function fitSpaceLabels(
  values: ReadonlyArray<string>,
  spaces: ReadonlyArray<ImportSpace>,
): Record<string, string | null> {
  const keys = spaceKeys(spaces)
  const out: Record<string, string | null> = {}
  for (const raw of values)
    for (const label of splitSpaceLabels(raw)) {
      const key = labelKey(label)
      if (key === '' || Object.hasOwn(out, key)) continue
      out[key] = matchLabel(key, keys)
    }
  return out
}

/** One row's filings: the spaces its labels map to, and the labels that map to none. */
export type RowSpaces = { spaces: Array<string>; unmapped: Array<string> }

export function spacesOfRow(
  cells: ReadonlyArray<string>,
  mapping: Mapping,
): RowSpaces {
  const spaces = new Set<string>()
  const unmapped = new Set<string>()
  mapping.forEach((t, column) => {
    if (t.target !== 'spaces') return
    for (const label of splitSpaceLabels(cells.at(column) ?? '')) {
      const key = labelKey(label)
      const id = Object.hasOwn(t.labels, key) ? t.labels[key] : null
      if (id === null) unmapped.add(key)
      else spaces.add(id)
    }
  })
  return { spaces: [...spaces], unmapped: [...unmapped] }
}

/**
 * A `spaces` column's head count: of its non-blank cells, how many map
 * every label, and each cell with a label that maps to none.
 */
export function summarizeSpaceColumn(
  values: ReadonlyArray<string>,
  labels: Record<string, string | null>,
): {
  found: number
  total: number
  failures: Array<{ row: number; raw: string; reason: string }>
} {
  let found = 0
  let total = 0
  const failures: Array<{ row: number; raw: string; reason: string }> = []
  values.forEach((raw, row) => {
    const cell = splitSpaceLabels(raw)
    if (cell.length === 0) return
    total += 1
    const miss = cell.find((l) => (labels[labelKey(l)] ?? null) === null)
    if (miss === undefined) found += 1
    else failures.push({ row, raw, reason: `"${miss}" matches no space` })
  })
  return { found, total, failures }
}

/** What a batch will file: records per space, and the rows whose labels map to none. */
export type SpaceTally = {
  bySpace: Map<string, number>
  /** Landing rows with labels, none of which maps to a space. */
  unmatched: number
}

const LANDS = new Set(['attach', 'create', 'merged'])

/**
 * The preview's per-space count. A merged row files its survivor's record,
 * so a space counts each landing record once.
 */
export function tallySpaces(
  rows: ReadonlyArray<{ rowNum: number; plan: RowPlan }>,
): SpaceTally {
  const records = new Map<string, Set<number>>()
  let unmatched = 0
  for (const { rowNum, plan } of rows) {
    if (!LANDS.has(plan.verdict)) continue
    const spaces = plan.spaces ?? []
    if (spaces.length === 0 && (plan.unmappedLabels ?? []).length > 0)
      unmatched += 1
    const record = plan.mergedInto ?? rowNum
    for (const id of spaces)
      records.set(id, (records.get(id) ?? new Set()).add(record))
  }
  return {
    bySpace: new Map([...records].map(([id, set]) => [id, set.size])),
    unmatched,
  }
}

/**
 * The mapping with each `spaces` column's label map filled from its cells,
 * or only `column`'s when one is named.
 */
export function withSpaceLabels(
  mapping: Mapping,
  rows: ReadonlyArray<{ cells: ReadonlyArray<string> }>,
  spaces: ReadonlyArray<ImportSpace>,
  column: number | null = null,
): Mapping {
  return mapping.map((t, i) =>
    t.target === 'spaces' && (column === null || column === i)
      ? {
          target: 'spaces',
          labels: fitSpaceLabels(
            rows.map((r) => r.cells.at(i) ?? ''),
            spaces,
          ),
        }
      : t,
  )
}

/** One distinct label of a `spaces` column, as the label panel lists it. */
export type SpaceLabelCount = {
  /** The label map's key (`labelKey`). */
  key: string
  /** The label as first spelled in the column. */
  label: string
  /** Rows holding it; a row naming it twice counts once. */
  rows: number
}

/**
 * Every distinct label a column's cells hold, ignoring case, in its first
 * spelling, with its row count: most rows first, then in the order the
 * column first names them.
 */
export function countSpaceLabels(
  values: ReadonlyArray<string>,
): Array<SpaceLabelCount> {
  const out = new Map<string, SpaceLabelCount>()
  for (const raw of values) {
    const seen = new Set<string>()
    for (const label of splitSpaceLabels(raw)) {
      const key = labelKey(label)
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      const at = out.get(key)
      if (at) at.rows += 1
      else out.set(key, { key, label: label.trim(), rows: 1 })
    }
  }
  // `sort` is stable, so equal counts keep the column's order.
  return [...out.values()].sort((a, b) => b.rows - a.rows)
}

/**
 * One label's space chosen by hand on a `spaces` column: the label map
 * takes it, and the label loses the AI's mark whatever it is set to.
 * Another target, or a key the column does not hold, is left as it was.
 */
export function pickSpaceLabel(
  target: ColumnTarget,
  key: string,
  spaceId: string | null,
): ColumnTarget {
  if (target.target !== 'spaces' || !Object.hasOwn(target.labels, key))
    return target
  const labels = { ...target.labels, [key]: spaceId }
  const proposed = Object.fromEntries(
    Object.entries(target.proposed ?? {}).filter(([k]) => k !== key),
  )
  return Object.keys(proposed).length === 0
    ? { target: 'spaces', labels }
    : { target: 'spaces', labels, proposed }
}

/**
 * The space each label took in earlier committed batches' `spaces`
 * columns, newest batch first: a label's newest mapping to a space wins,
 * and a label mapped to no space says nothing.
 */
export function priorSpaceLabels(
  mappings: ReadonlyArray<Mapping>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const mapping of mappings)
    for (const t of mapping) {
      if (t.target !== 'spaces') continue
      for (const [key, spaceId] of Object.entries(t.labels))
        if (spaceId !== null && !out.has(key)) out.set(key, spaceId)
    }
  return out
}

/**
 * A freshly filled `spaces` column with the earlier batches' picks laid in,
 * as if picked by hand here: never marked as the AI's. A pick whose space
 * is no longer live is passed over, so the label keeps its fit.
 */
export function withPriorLabels(
  target: ColumnTarget,
  prior: ReadonlyMap<string, string>,
  liveSpaceIds: ReadonlySet<string>,
): ColumnTarget {
  if (target.target !== 'spaces') return target
  const labels = { ...target.labels }
  const proposed = { ...target.proposed }
  for (const key of Object.keys(labels)) {
    const spaceId = prior.get(key)
    if (spaceId === undefined || !liveSpaceIds.has(spaceId)) continue
    labels[key] = spaceId
    delete proposed[key]
  }
  return Object.keys(proposed).length === 0
    ? { target: 'spaces', labels }
    : { target: 'spaces', labels, proposed }
}

/** An AI pick for one label: the space, and the model's confidence. */
export type SpaceLabelPick = { spaceId: string; confidence: number }

/** The confidence from which an AI pick arrives selected. */
export const PICK_CONFIDENCE = 0.8

/**
 * A freshly filled `spaces` column with the AI's picks laid in: a label
 * that matched nothing takes a pick at `PICK_CONFIDENCE` or above, marked
 * as proposed. A label a space already names keeps its match.
 */
export function withLabelPicks(
  target: ColumnTarget,
  picks: Readonly<Record<string, SpaceLabelPick>>,
): ColumnTarget {
  if (target.target !== 'spaces') return target
  const labels = { ...target.labels }
  const proposed: Record<string, number> = {}
  for (const [key, pick] of Object.entries(picks)) {
    if (!Object.hasOwn(labels, key) || labels[key] !== null) continue
    if (!(pick.confidence >= PICK_CONFIDENCE)) continue
    labels[key] = pick.spaceId
    proposed[key] = pick.confidence
  }
  return Object.keys(proposed).length === 0
    ? { target: 'spaces', labels }
    : { target: 'spaces', labels, proposed }
}
