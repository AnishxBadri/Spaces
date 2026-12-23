import type {
  AssembledHop,
  ContextEdge,
  ContextItem,
  ContextKind,
} from './types'
import { docOfRef, parseRef } from './ref'
import { truncate } from './render'

/**
 * The ranker, the pure half of the context assembler: candidates in, ranked
 * and trimmed items out. No database, model or clock (`asOf` is an input), so
 * the same candidates always give the same output.
 *
 * - Score = hop × edge × kind prior × recency, × `superseded` when a newer
 *   version replaces the item. A lexical lane, when the task carried text,
 *   is fused by reciprocal rank fusion.
 * - Standing sources take a reserved share of the budget, filled in a fixed
 *   order: the mandate (cut to half the share, never dropped), the path's
 *   criteria and guidance lines (in the order handed, {@link LINES_MAX} at
 *   most), then glossary terms. Hop-0 attributes land first; one chunk per
 *   document before any second.
 * - The similar lane holds other records' items, so it scores `similar` ×
 *   embedding similarity and takes its own capped slice right after the
 *   hop-0 floor: neither it nor the graph can crowd the other out.
 * - Peers are capped at `peerMax` (nearest stage, newest, ref), each a step
 *   below the last, so they compete for the budget rather than flood it.
 */

// ---------- input ----------

export type Candidate = ContextItem & {
  hop: AssembledHop
  /** Edge the walk took to reach this item (hop ≥ 1). */
  edge?: ContextEdge
  /** 1-based rank in the lexical lane, when the task carried text. */
  lexicalRank?: number | undefined
  /** `1 − cosine distance` to the anchor; only a `similar` item has one. */
  similarity?: number | undefined
  /** The target of a `supersedes` link: a newer version replaces it. */
  superseded?: boolean | undefined
  /**
   * A peer's stage distance from the seed's (0 is the same stage); null when
   * either has none. Only an `edge: 'peer'` item reads it.
   */
  stageDistance?: number | null | undefined
}

export type Weights = {
  hop: Record<0 | 1 | 2, number>
  edge: Record<ContextEdge, number>
  /**
   * Factor on a superseded item's score. Below 1 so the newer version ranks
   * above it; above 0 because nothing is deleted and it is still true history.
   */
  superseded: number
  prior: Record<Exclude<ContextKind, StandingKind>, number>
  /**
   * The judgment-memory lane's prior, in place of hop × edge × kind: another
   * record's close_reason is never as much about this record as this
   * record's own hop-0 facts (weight 1), so it sits below them.
   */
  similar: number
  /** Factor between one ranked peer and the next. */
  peerStep: number
  /** Half-life in days; null = no decay. */
  halfLifeDays: Record<ContextKind, number | null>
  /** RRF constant. */
  rrfK: number
}

export const DEFAULT_WEIGHTS: Weights = {
  hop: { 0: 1, 1: 0.6, 2: 0.3 },
  edge: {
    references: 1,
    tagged_in: 1,
    space: 0.8,
    mentions: 0.7,
    co_investor: 0.6,
    derived_from: 0.5,
    peer: 0.5,
    supersedes: 0.5,
  },
  superseded: 0.5,
  prior: {
    attribute: 1,
    memo: 0.9,
    event: 0.8,
    note: 0.7,
    doc_chunk: 0.6,
    interaction: 0.6,
    task: 0.5,
  },
  halfLifeDays: {
    attribute: null,
    doc_chunk: null, // a deck is true until superseded
    event: 30,
    task: 30,
    interaction: 60,
    note: 180,
    memo: 365,
    mandate: null,
    glossary: null,
    criteria: null,
    guidance: null,
  },
  similar: 0.5,
  peerStep: 0.9,
  rrfK: 60,
}

export type RankOptions = {
  /** ISO 8601. The only clock the ranker knows. */
  asOf: string
  /** Characters. Callers convert from tokens (× 4). */
  budgetChars: number
  /** Share of budget reserved for standing sources. Default {@link STANDING_SHARE}. */
  standingShare?: number
  /**
   * Most of the budget the similar lane may take. Default
   * {@link SIMILAR_SHARE}. Unused, it returns to the pool.
   */
  similarShare?: number
  /** Most peers kept. Default {@link PEER_MAX}. */
  peerMax?: number
  weights?: Partial<Weights>
}

// ---------- output ----------

export type RankedItem = ContextItem & {
  hop: AssembledHop
  /** hop × edge × prior × recency; null for standing items. */
  structural: number | null
  /** Final ordering key: structural, or the RRF sum when a lexical lane ran. */
  score: number | null
}

export type DropReason =
  'budget' | 'standing_budget' | 'similar_budget' | 'peer_cap'

/** The standing sources' reserved share of `budgetChars`. */
export const STANDING_SHARE = 0.3

/** Most criteria and guidance lines that stand, together. */
export const LINES_MAX = 12

/** The kinds that stand rather than rank, in the order they fill the share. */
const STANDING_ORDER = ['mandate', 'criteria', 'guidance', 'glossary'] as const
type StandingKind = (typeof STANDING_ORDER)[number]
const isStanding = (kind: ContextKind): kind is StandingKind =>
  STANDING_ORDER.some((k) => k === kind)

/** The similar lane's cap, as a share of `budgetChars`. */
export const SIMILAR_SHARE = 0.15

/** The peer set's cap: the leaf space's nearest companies. */
export const PEER_MAX = 5

export type RankResult = {
  /** Standing items first (mandate, criteria, guidance, glossary), then ranked. */
  items: ReadonlyArray<RankedItem>
  dropped: ReadonlyArray<{ ref: string; reason: DropReason }>
  /** Characters used, for the caller's own accounting. */
  usedChars: number
}

// ---------- scoring ----------

const DAY_MS = 86_400_000

function recency(
  kind: ContextKind,
  at: string | null,
  asOfMs: number,
  w: Weights,
): number {
  const hl = w.halfLifeDays[kind]
  if (hl == null || at == null) return 1
  const ageDays = Math.max(0, (asOfMs - Date.parse(at)) / DAY_MS)
  return Math.pow(0.5, ageDays / hl)
}

function structural(c: Candidate, asOfMs: number, w: Weights): number {
  if (c.hop === 'standing' || isStanding(c.kind)) return 0
  const demote = c.superseded === true ? w.superseded : 1
  if (c.hop === 'similar') return w.similar * (c.similarity ?? 0) * demote
  const edge = c.hop === 0 ? 1 : c.edge ? w.edge[c.edge] : 1
  return (
    w.hop[c.hop] *
    edge *
    w.prior[c.kind] *
    recency(c.kind, c.at, asOfMs, w) *
    demote
  )
}

/** Total order: score desc → at desc (null last) → ref asc. Never row order. */
function compare(a: RankedItem, b: RankedItem): number {
  const sa = a.score ?? -1
  const sb = b.score ?? -1
  if (sa !== sb) return sb - sa
  if (a.at !== b.at) {
    if (a.at == null) return 1
    if (b.at == null) return -1
    return a.at < b.at ? 1 : -1
  }
  return byRef(a.ref, b.ref)
}

/** Ref asc, except one document's chunks, which go in page order. */
function byRef(a: string, b: string): number {
  const pa = parseRef(a)
  const pb = parseRef(b)
  if (pa?.kind === 'doc' && pb?.kind === 'doc' && pa.entityId === pb.entityId)
    return pa.idx - pb.idx
  return a < b ? -1 : a > b ? 1 : 0
}

/** Peers in rank order: nearest stage (unknown last), newest, ref. */
function comparePeers(a: Candidate, b: Candidate): number {
  const da = a.stageDistance ?? Number.POSITIVE_INFINITY
  const db = b.stageDistance ?? Number.POSITIVE_INFINITY
  if (da !== db) return da - db
  if (a.at !== b.at) {
    if (a.at == null) return 1
    if (b.at == null) return -1
    return a.at < b.at ? 1 : -1
  }
  return byRef(a.ref, b.ref)
}

// ---------- rank ----------

export function rank(
  candidates: ReadonlyArray<Candidate>,
  opts: RankOptions,
): RankResult {
  const w: Weights = { ...DEFAULT_WEIGHTS, ...opts.weights }
  const asOfMs = Date.parse(opts.asOf)
  if (Number.isNaN(asOfMs)) throw new Error(`rank: asOf is not a date`)
  const share = opts.standingShare ?? STANDING_SHARE

  // Dedupe by ref: the walk can reach one row by two edges. Keep the first
  // in input order — callers emit hop 0 before hop 1.
  const seen = new Set<string>()
  const unique = candidates.filter((c) =>
    seen.has(c.ref) ? false : (seen.add(c.ref), true),
  )

  const standing = unique.filter(
    (c) => c.hop === 'standing' || isStanding(c.kind),
  )
  const similar = unique.filter(
    (c) => c.hop === 'similar' && !standing.includes(c),
  )
  const dropped: Array<{ ref: string; reason: DropReason }> = []

  // Peers: ranked among themselves, capped, each a step below the last.
  const peerMax = opts.peerMax ?? PEER_MAX
  const peerStep = new Map<string, number>()
  unique
    .filter(
      (c) => c.edge === 'peer' && !standing.includes(c) && !similar.includes(c),
    )
    .sort(comparePeers)
    .forEach((c, i) => {
      if (i < peerMax) peerStep.set(c.ref, Math.pow(w.peerStep, i))
      else dropped.push({ ref: c.ref, reason: 'peer_cap' })
    })
  const graph = unique.filter(
    (c) =>
      !standing.includes(c) &&
      !similar.includes(c) &&
      (c.edge !== 'peer' || peerStep.has(c.ref)),
  )

  const lexical = new Map<string, number>()
  for (const c of graph)
    if (c.lexicalRank != null) lexical.set(c.ref, c.lexicalRank)
  const scored: Array<RankedItem> = graph.map((c) => {
    const s = structural(c, asOfMs, w) * (peerStep.get(c.ref) ?? 1)
    return { ...strip(c), hop: c.hop, structural: s, score: s }
  })
  scored.sort(compare)

  // Lexical lane present → fuse by RRF; otherwise score stays structural.
  if (lexical.size > 0) {
    scored.forEach((c, i) => {
      const structRank = i + 1
      let s = 1 / (w.rrfK + structRank)
      const lr = lexical.get(c.ref)
      if (lr != null) s += 1 / (w.rrfK + lr)
      c.score = s
    })
    scored.sort(compare)
  }

  // Similar: its own lane, never fused with the graph's.
  const similarRanked: Array<RankedItem> = similar.map((c) => {
    const s = structural(c, asOfMs, w)
    return { ...strip(c), hop: c.hop, structural: s, score: s }
  })
  similarRanked.sort(compare)

  // Standing, in the fixed order of its kinds. Criteria and guidance keep
  // the order they came in (nearest space first); a mandate or a term sorts
  // by ref. The sort is stable, so a tie keeps input order.
  const kindAt = (k: ContextKind) =>
    isStanding(k) ? STANDING_ORDER.indexOf(k) : STANDING_ORDER.length
  const standingRanked: Array<RankedItem> = standing
    .map((c) => ({
      ...strip(c),
      hop: 'standing' as const,
      structural: null,
      score: null,
    }))
    .sort((a, b) => {
      if (a.kind !== b.kind) return kindAt(a.kind) - kindAt(b.kind)
      if (a.kind === 'criteria' || a.kind === 'guidance') return 0
      return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0
    })

  // ---------- budget ----------
  const out: Array<RankedItem> = []
  let used = 0

  // Reserved share for standing sources; whatever it doesn't use returns
  // to the pool. The mandate is cut to fit, never dropped; every other
  // standing item fits whole or is dropped.
  const standingBudget = Math.floor(opts.budgetChars * share)
  let standingUsed = 0
  let lines = 0
  for (const s of standingRanked) {
    if (s.kind === 'mandate') {
      const cut = { ...s, text: cutMandate(s.text, standingBudget / 2) }
      out.push(cut)
      standingUsed += cut.text.length
      continue
    }
    const isLine = s.kind === 'criteria' || s.kind === 'guidance'
    const n = s.text.length
    if (standingUsed + n <= standingBudget && (!isLine || lines < LINES_MAX)) {
      out.push(s)
      standingUsed += n
      if (isLine) lines += 1
    } else dropped.push({ ref: s.ref, reason: 'standing_budget' })
  }
  used += standingUsed

  const remaining = () => opts.budgetChars - used
  const take = (c: RankedItem) => {
    out.push(c)
    used += c.text.length
  }

  // Floor 1: hop-0 attributes, then a seed document's own chunks, in
  // ranked order, before anything else.
  const rest: Array<RankedItem> = []
  const floor: Array<RankedItem> = [
    ...scored.filter((c) => c.hop === 0 && c.kind === 'attribute'),
    ...scored.filter((c) => c.hop === 0 && c.kind === 'doc_chunk'),
  ]
  for (const c of floor) {
    if (c.text.length <= remaining()) take(c)
    else dropped.push({ ref: c.ref, reason: 'budget' })
  }
  const inFloor = new Set(floor)
  for (const c of scored) if (!inFloor.has(c)) rest.push(c)

  // The similar lane's slice, capped at its share and at what the floor
  // left. Reserved here, before the rest of the graph, so the graph cannot
  // starve it; appended after the graph, so it reads as what it is — the
  // sideways look, after everything about this record.
  const similarOut: Array<RankedItem> = []
  const similarBudget = Math.min(
    Math.floor(opts.budgetChars * (opts.similarShare ?? SIMILAR_SHARE)),
    remaining(),
  )
  let similarUsed = 0
  for (const c of similarRanked) {
    const n = c.text.length
    if (similarUsed + n <= similarBudget) {
      similarOut.push(c)
      similarUsed += n
    } else dropped.push({ ref: c.ref, reason: 'similar_budget' })
  }
  used += similarUsed

  // Floor 2: one chunk per document before any document's second. Greedy
  // skip-and-continue so a small item after a big one still fits.
  const docsSeen = new Set<string>()
  const deferred: Array<RankedItem> = []
  for (const c of rest) {
    const doc = c.kind === 'doc_chunk' ? docOfRef(c.ref) : null
    if (doc && docsSeen.has(doc)) {
      deferred.push(c)
      continue
    }
    if (c.text.length <= remaining()) {
      take(c)
      if (doc) docsSeen.add(doc)
    } else dropped.push({ ref: c.ref, reason: 'budget' })
  }
  for (const c of deferred) {
    if (c.text.length <= remaining()) take(c)
    else dropped.push({ ref: c.ref, reason: 'budget' })
  }
  out.push(...similarOut)

  return {
    items: out,
    dropped,
    usedChars: used,
  }
}

/**
 * The mandate within `cap` characters: its head line (stages, geos, check)
 * whole, whatever the cap, and its body cut to the room left.
 */
function cutMandate(text: string, cap: number): string {
  if (text.length <= cap) return text
  const nl = text.indexOf('\n')
  if (nl < 0) return text
  const head = text.slice(0, nl)
  const room = Math.floor(cap) - head.length - 1
  // Room for no more than an ellipsis: the head stands alone.
  if (room < 2) return head
  return `${head}\n${truncate(text.slice(nl + 1), room)}`
}

function strip(c: Candidate): ContextItem {
  return {
    ref: c.ref,
    kind: c.kind,
    text: c.text,
    entityIds: c.entityIds,
    at: c.at,
    ...(c.otherCompany === undefined ? {} : { otherCompany: c.otherCompany }),
  }
}
