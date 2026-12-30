import { Effect } from 'effect'
import type { AnyOf, DecisionReading } from '@spaces/core/ai/decision'

/**
 * The level-by-level walk of the space tree, shared by Suggest spaces
 * (a person's or a deal's proposals) and the filing chain (a company's
 * candidates when no embedding model is set). Pure but for `ask`, the one
 * decision per level the caller supplies.
 * - One question over the top-level spaces, then one over the children of
 *   each space picked, with `stays here` as an answer, until a branch ends.
 *   A branch ends at the deepest space picked on it, at the lowest
 *   confidence along it. Each option shows its criteria, or else the names
 *   of what it contains; no question lists the whole tree.
 * - `whyNot` names a space that may not end a branch; such a space is still
 *   walked through when something below it may.
 * - Breadth first, so every branch gets its next level before any gets two
 *   more, and the call limit cuts the deepest, least confident levels.
 */

/** A live space as the walk reads it. */
export type TreeSpace = {
  id: string
  parentId: string | null
  name: string
  /** Its path of names ("Energy / Storage / Grid batteries"). */
  label: string
  criteria: string | null
}

export type Tree = {
  byId: ReadonlyMap<string, TreeSpace>
  /** The live spaces directly under a space, or the top level for null. */
  children: (id: string | null) => ReadonlyArray<TreeSpace>
}

/** The tree over `nodes`, children in the order `nodes` lists them. */
export function buildTree(nodes: ReadonlyArray<TreeSpace>): Tree {
  const byId = new Map<string, TreeSpace>()
  const under = new Map<string | null, Array<TreeSpace>>()
  for (const node of nodes) {
    byId.set(node.id, node)
    under.set(node.parentId, [...(under.get(node.parentId) ?? []), node])
  }
  return { byId, children: (id) => under.get(id) ?? [] }
}

/**
 * Whether a space is worth offering: it may end a branch, or something below
 * it may.
 */
export function leadsSomewhere(
  tree: Tree,
  proposable: (s: TreeSpace) => boolean,
): (s: TreeSpace) => boolean {
  const memo = new Map<string, boolean>()
  const leads = (s: TreeSpace): boolean => {
    const known = memo.get(s.id)
    if (known !== undefined) return known
    const out = proposable(s) || tree.children(s.id).some(leads)
    memo.set(s.id, out)
    return out
  }
  return leads
}

/** At most this many picks at one level. */
export const PICKS_PER_LEVEL = 3
/** At most this many model calls for one walk. */
export const WALK_CALLS_MAX = 12
const CRITERIA_CHARS = 200
const CONTAINS_MAX = 8
/** The answer that ends a branch at the space above the options. */
export const STAYS_HERE = 'stays here'

export const WALK_INSTRUCTIONS = [
  'Place the record below in the fund’s space tree, one level at a time. A space is a market, sector or theme the fund tracks, and its criteria say what belongs in it. A record may sit under several spaces, or under none.',
  `Each question lists the spaces at one level. Answer with at most ${String(PICKS_PER_LEVEL)} of their ids, most likely first, each with a confidence between 0 and 1, and give a short reason. Where "${STAYS_HERE}" is listed, it means the record belongs in the space above and none of the listed spaces fits it better. Propose only what the context supports; an empty answer is right when nothing fits.`,
].join('\n')

export const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** One option: its name, then its criteria, or else what it contains. */
function optionLines(s: TreeSpace, tree: Tree): string {
  const head = `${s.id} — ${s.name}`
  if (s.criteria !== null)
    return `${head}\n  Criteria: ${oneLine(s.criteria, CRITERIA_CHARS)}`
  const inside = tree
    .children(s.id)
    .slice(0, CONTAINS_MAX)
    .map((c) => c.name)
  return inside.length === 0
    ? head
    : `${head}\n  Contains: ${inside.join(', ')}`
}

export const branchLine = (path: ReadonlyArray<TreeSpace>) =>
  path.map((s) => s.name).join(' › ')

function question(
  record: string,
  path: ReadonlyArray<TreeSpace>,
  options: ReadonlyArray<TreeSpace>,
  tree: Tree,
  staysHere: boolean,
): string {
  const parent = path.at(-1)
  return [
    parent === undefined
      ? `Which of these top-level spaces does "${record}" belong under, if any?`
      : `"${record}" belongs under ${branchLine(path)}. Which of the spaces inside ${parent.name} fits it better, if any?`,
    'Spaces (id — name):',
    ...options.map((o) => optionLines(o, tree)),
    ...(staysHere && parent !== undefined
      ? [`${STAYS_HERE} — ${parent.name} itself`]
      : []),
  ].join('\n')
}

export type Dropped = { spaceId: string; why: string }

/** One pick at a level: a space to go down into, or null for `stays here`. */
type LevelPick = { to: TreeSpace | null; confidence: number | undefined }

/** One level's answer, as the walk reads it. */
export type LevelAnswer = Pick<
  DecisionReading<AnyOf<string>>,
  'answer' | 'dropped' | 'readable' | 'reason'
>

/**
 * One level's answer held to the options it was asked over: the decision
 * already admits only those, so what is left is to say why each answer it
 * dropped was dropped. A dropped answer is never followed and never a failure.
 */
function keepAtLevel(
  answer: LevelAnswer,
  level: {
    parent: TreeSpace | null
    options: ReadonlyArray<TreeSpace>
    tree: Tree
    whyNot: (s: TreeSpace) => string | null
  },
): { picks: Array<LevelPick>; dropped: Array<Dropped> } {
  const offered = new Map(level.options.map((o) => [o.id, o]))
  const nameOf = (id: string) => offered.get(id)?.label ?? `"${STAYS_HERE}"`
  const picks = answer.answer.map((p) => ({
    to: offered.get(p.pick) ?? null,
    confidence: p.confidence,
  }))
  const dropped = answer.dropped.map((d): Dropped => {
    switch (d.why) {
      case 'repeat':
        return { spaceId: d.value, why: `${nameOf(d.value)} was named twice` }
      case 'past-max':
        return {
          spaceId: d.value,
          why: `${nameOf(d.value)} is past the first ${String(PICKS_PER_LEVEL)} at its level`,
        }
      case 'off-list': {
        // A space kept off the list because it can lead to no proposal says why.
        const known =
          d.value === STAYS_HERE ? level.parent : level.tree.byId.get(d.value)
        const why =
          known !== undefined && known !== null ? level.whyNot(known) : null
        return {
          spaceId: d.value,
          why:
            why ?? `${JSON.stringify(d.value)} is not among the spaces asked`,
        }
      }
    }
  })
  return { picks, dropped }
}

/** A branch being walked: the spaces picked on it so far, top first. */
export type Branch = {
  path: ReadonlyArray<TreeSpace>
  /** The lowest confidence given along it. */
  confidence: number | undefined
  /** The reason given at the level that last moved it. */
  reason: string | undefined
}

/** Where a branch ended, and the space it ended at. */
export type BranchEnd = Branch & { at: TreeSpace }

const lowest = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b)

/** Most confident first; a pick with no confidence last. */
const byConfidence = (
  a: { confidence: number | undefined },
  b: { confidence: number | undefined },
) => (b.confidence ?? -1) - (a.confidence ?? -1)

/** What a walk found. */
export type Walked = {
  /** Every branch end, in the order the walk reached it. */
  ends: Array<BranchEnd>
  dropped: Array<Dropped>
  /** Whether the top level's answer could be read at all. */
  readable: boolean
}

/**
 * The walk itself. `ask(subject, ids)` is one decision over a level's ids; a
 * failure of it fails the walk. Nothing is walked when no top-level space
 * leads anywhere (the caller checks `leads` first).
 */
export const walkTreeProgram = Effect.fn('walkTree')(function* <TError>(
  walk: {
    tree: Tree
    record: string
    whyNot: (s: TreeSpace) => string | null
    leads: (s: TreeSpace) => boolean
  },
  ask: (
    subject: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<LevelAnswer, TError>,
): Effect.fn.Return<Walked, TError> {
  const { tree, whyNot, leads } = walk
  const dropped: Array<Dropped> = []
  const ends: Array<BranchEnd> = []
  const open: Array<Branch> = [
    { path: [], confidence: undefined, reason: undefined },
  ]
  let calls = 0
  let readable = false
  for (let b = open.shift(); b !== undefined; b = open.shift()) {
    const parent = b.path.at(-1) ?? null
    const options = tree.children(parent?.id ?? null).filter(leads)
    if (parent !== null && (options.length === 0 || calls >= WALK_CALLS_MAX)) {
      ends.push({ ...b, at: parent })
      continue
    }
    const staysHere = parent !== null && whyNot(parent) === null
    calls += 1
    const answer = yield* ask(
      question(walk.record, b.path, options, tree, staysHere),
      [...options.map((o) => o.id), ...(staysHere ? [STAYS_HERE] : [])],
    )
    if (parent === null) readable = answer.readable
    const reason = answer.reason
    const level = keepAtLevel(answer, { parent, options, tree, whyNot })
    dropped.push(...level.dropped)
    const deeper = level.picks.flatMap((p) =>
      p.to === null ? [] : [{ to: p.to, confidence: p.confidence }],
    )
    if (parent === null || deeper.length > 0) {
      // A deeper pick beside `stays here` wins: the branch ends at the
      // deepest space picked on it.
      for (const p of deeper.sort(byConfidence))
        open.push({
          path: [...b.path, p.to],
          confidence: lowest(b.confidence, p.confidence),
          reason,
        })
      continue
    }
    // `stays here`, or nothing below fits: the branch ends at the parent.
    const here = level.picks.find((p) => p.to === null)
    ends.push(
      here === undefined
        ? { ...b, at: parent }
        : {
            path: b.path,
            confidence: lowest(b.confidence, here.confidence),
            reason: reason ?? b.reason,
            at: parent,
          },
    )
  }
  return { ends, dropped, readable }
})

/**
 * The branch ends that may be proposed, most confident first and at most
 * `max`; every other end is dropped with why.
 */
export function rankEnds(
  ends: ReadonlyArray<BranchEnd>,
  whyNot: (s: TreeSpace) => string | null,
  max: number,
): { kept: Array<BranchEnd>; dropped: Array<Dropped> } {
  const dropped: Array<Dropped> = []
  const ranked: Array<BranchEnd> = []
  for (const e of ends) {
    const why = whyNot(e.at)
    if (why === null) ranked.push(e)
    else dropped.push({ spaceId: e.at.id, why })
  }
  ranked.sort(byConfidence)
  for (const e of ranked.slice(max))
    dropped.push({
      spaceId: e.at.id,
      why: `${e.at.label} is past the first ${String(max)}`,
    })
  return { kept: ranked.slice(0, max), dropped }
}
