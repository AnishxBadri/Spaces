import { truncate } from '@spaces/core/context/render'

/**
 * The space tree as an outline an assistant reads in one call: rows in,
 * text out. Pure, so the folding rules are tested without a database.
 * - One line per space, two spaces of indent per level, children by name.
 * - A hidden part of the tree is one line under the shown space it hangs
 *   from, `n more under <name>`, so the assistant knows what to ask next.
 *   Every hidden space is counted on exactly one such line.
 */

export type MapSpace = {
  id: string
  name: string
  /** Its parent; null, or a space not handed in, makes it a start. */
  parentId: string | null
  /** Live companies filed in it or below it, each once. */
  companies: number
  /** The live criteria text, or null. */
  criteria: string | null
  /** By its own flag or an ancestor's: the line names it and nothing more. */
  sensitive: boolean
}

export type SpaceMap = {
  outline: string
  /** Spaces given a line. */
  shown: number
  /** Spaces handed in: everything under the starting point. */
  total: number
  /** Whether any line folds spaces away. */
  folded: boolean
  /** Shown spaces that are not sensitive: what the outline reveals. */
  reveals: ReadonlyArray<string>
  /** Every shown space, in outline order: what each line stands for. */
  lines: ReadonlyArray<{ id: string; name: string }>
}

export const MAP_DEPTH_DEFAULT = 2
export const MAP_BUDGET_DEFAULT = 4000
const CRITERIA_MAX = 120

const byName = (a: MapSpace, b: MapSpace) =>
  a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const firstLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '') ?? ''

const companiesOf = (n: number) =>
  `${String(n)} ${n === 1 ? 'company' : 'companies'}`

/**
 * A space's own line, without indent. A brief line is the name and its
 * count, for a reader that passes names: no id and no criteria.
 */
function spaceLine(s: MapSpace, brief: boolean): string {
  if (brief)
    return s.sensitive ? s.name : `${s.name} · ${companiesOf(s.companies)}`
  if (s.sensitive) return `${s.name} · ${s.id} · sensitive`
  const criteria = s.criteria === null ? '' : firstLine(s.criteria)
  return [
    s.name,
    companiesOf(s.companies),
    s.id,
    ...(criteria === '' ? [] : [truncate(criteria, CRITERIA_MAX)]),
  ].join(' · ')
}

const foldLine = (n: number, under: MapSpace | null) =>
  under === null
    ? // Counts every space folded away, not the top-level ones alone, and no
      // `under` reaches them: a larger budget does.
      `${String(n)} more in top-level spaces not shown (raise budget)`
    : `${String(n)} more under ${under.name}`

/**
 * The outline of `spaces`, from the rows with no parent among them.
 * - Levels past `depth` fold under their parent.
 * - `brief` prints each line without its id and criteria.
 * - Past `budget` characters the deepest shown level folds first, then the
 *   last shown children of the widest top-level space one at a time. A
 *   top-level space folds only once nothing below the top is shown and the
 *   outline still passes the budget, last first; the first always stays.
 */
export function spaceOutline(
  spaces: ReadonlyArray<MapSpace>,
  opts: { depth: number; budget: number; brief?: boolean },
): SpaceMap {
  const brief = opts.brief === true
  const ids = new Set(spaces.map((s) => s.id))
  const children = new Map<string, Array<MapSpace>>()
  const roots: Array<MapSpace> = []
  for (const s of spaces) {
    if (s.parentId === null || !ids.has(s.parentId)) {
      roots.push(s)
      continue
    }
    const list = children.get(s.parentId) ?? []
    list.push(s)
    children.set(s.parentId, list)
  }
  roots.sort(byName)
  for (const list of children.values()) list.sort(byName)
  const kids = (s: MapSpace) => children.get(s.id) ?? []

  const sizes = new Map<string, number>()
  const size = (s: MapSpace): number => {
    const known = sizes.get(s.id)
    if (known !== undefined) return known
    const n = 1 + kids(s).reduce((sum, c) => sum + size(c), 0)
    sizes.set(s.id, n)
    return n
  }
  const hiddenOf = (list: ReadonlyArray<MapSpace>, from: number) =>
    list.slice(from).reduce((sum, c) => sum + size(c), 0)

  // How many of each space's children are shown, a prefix; `topKeep` is the roots'.
  const keep = new Map<string, number>()
  const levelOf = new Map<string, number>()
  const place = (s: MapSpace, level: number) => {
    levelOf.set(s.id, level)
    keep.set(s.id, level < opts.depth - 1 ? kids(s).length : 0)
    for (const c of kids(s)) place(c, level + 1)
  }
  for (const r of roots) place(r, 0)
  let topKeep = roots.length

  const render = () => {
    const lines: Array<string> = []
    const shown: Array<MapSpace> = []
    let folded = false
    const visit = (s: MapSpace, level: number) => {
      lines.push(`${'  '.repeat(level)}${spaceLine(s, brief)}`)
      shown.push(s)
      const list = kids(s)
      const k = keep.get(s.id) ?? 0
      for (const c of list.slice(0, k)) visit(c, level + 1)
      const hidden = hiddenOf(list, k)
      if (hidden > 0) {
        lines.push(`${'  '.repeat(level + 1)}${foldLine(hidden, s)}`)
        folded = true
      }
    }
    for (const r of roots.slice(0, topKeep)) visit(r, 0)
    const hiddenTop = hiddenOf(roots, topKeep)
    if (hiddenTop > 0) {
      lines.push(foldLine(hiddenTop, null))
      folded = true
    }
    return { text: lines.join('\n'), shown, folded }
  }

  let out = render()
  while (out.text.length > opts.budget) {
    const deepest = Math.max(0, ...out.shown.map((s) => levelOf.get(s.id) ?? 0))
    if (deepest >= 2) {
      for (const s of out.shown)
        if (levelOf.get(s.id) === deepest - 1) keep.set(s.id, 0)
    } else if (deepest === 1) {
      // The widest top-level space; on a tie, the later one.
      let widest: MapSpace | null = null
      for (const r of roots.slice(0, topKeep))
        if ((keep.get(r.id) ?? 0) >= (widest ? (keep.get(widest.id) ?? 0) : 1))
          widest = r
      if (widest === null) break
      keep.set(widest.id, (keep.get(widest.id) ?? 0) - 1)
    } else if (topKeep > 1) {
      topKeep -= 1
    } else break
    out = render()
  }

  return {
    outline: out.text,
    shown: out.shown.length,
    total: spaces.length,
    folded: out.folded,
    reveals: out.shown.filter((s) => !s.sensitive).map((s) => s.id),
    lines: out.shown.map((s) => ({ id: s.id, name: s.name })),
  }
}
