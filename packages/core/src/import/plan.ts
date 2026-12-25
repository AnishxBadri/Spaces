import { normalizeName } from '@spaces/sdk/identity'
import {
  cellReason,
  columnLetter,
  columnName,
  readCell,
  specFor,
} from './mapping'
import { resolveReferenceCells } from './references'
import { spacesOfRow } from './spaces'
import {
  FIRST_NAME_SLUG,
  LAST_NAME_SLUG,
  joinName,
} from '../attributes/person-name'
import type { CoreIdentityKey, ObjectKind } from '../attributes/registry'
import type { MappingRegistry } from './mapping'
import type {
  ReferenceCell,
  ReferenceColumn,
  ReferenceLookup,
  RelatedLookup,
} from './references'
import type {
  CollisionDecision,
  ImportAlsoCreate,
  ImportCellIssue,
  ImportCellValue,
  ImportCreator,
  ImportReference,
  ImportVerdict,
  Mapping,
  RelatedValues,
  RowPlan,
} from '@spaces/db/schema/import'

/**
 * **Resolve preview** — the rules that turn staged rows into stored plans,
 * pure. The database half (the identity lookup through `previewResolve`,
 * persistence) lives in apps/web; everything decided without a query is
 * here: how one row reads under the mapping, which creator a row goes
 * through, and what two rows of one file claiming one identity key become —
 * the case `resolveEntity` cannot see, because the second row does not exist
 * yet when the first is written.
 *
 * The plan's shape is declared at `import_row.plan` and re-exported here.
 */
export type {
  CollisionDecision,
  ImportAlsoCreate,
  ImportCellIssue,
  ImportCellValue,
  ImportCreator,
  ImportReference,
  ImportVerdict,
  RowPlan,
}

// ---------------------------------------------------------------------------
// Creators
// ---------------------------------------------------------------------------

/**
 * The door a new record of this object goes through. `resolveEntity` owns
 * people and companies; a deal is born by its own path (`createDeal`), a
 * custom record by `createRecordProgram` — neither goes through the
 * resolver, so the plan names which one rather than implying one door.
 */
export function creatorFor(kind: ObjectKind | null): ImportCreator {
  if (kind === 'company' || kind === 'person') return 'resolveEntity'
  if (kind === 'deal') return 'dealBirth'
  return 'createRecordProgram'
}

/** How a creator reads in a row's why lane. */
export const CREATOR_LABELS: Record<ImportCreator, string> = {
  resolveEntity: 'resolveEntity',
  dealBirth: 'deal birth',
  createRecordProgram: 'createRecordProgram',
}

/**
 * The refusal of the two creators that are not the resolver — a deal and a
 * custom record both need a name at birth (`createRecordProgram`'s words).
 */
export const NEEDS_NAME = 'Every record needs a name'

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

export type ReadRow = {
  /** The name cell, trimmed; null when blank. */
  name: string | null
  /** Identity key → the cell as read (not yet normalised). */
  keys: Partial<Record<CoreIdentityKey, string>>
  patch: Record<string, ImportCellValue>
  /**
   * The cells that stop a row: a name cell that did not read, and a required
   * reference that found nothing.
   */
  errors: Array<ImportCellIssue>
  /** Every other cell that did not read, with its reason; the row lands without it. */
  skippedCells: Array<ImportCellIssue>
  /** Non-blank reference cells, waiting on their lookup (`withReferences`). */
  refs: Array<ReferenceCell>
  /** Reference cells the lookup settled. */
  references: Array<ImportReference>
  /** The spaces its `spaces` columns map to; absent when none. */
  spaces?: Array<string>
  /** Labels in its `spaces` columns that map to none; absent when none. */
  unmappedLabels?: Array<string>
  /** Its `created` column's day, `YYYY-MM-DD`; absent when blank or refused. */
  createdAt?: string
  /**
   * The fields its `related` columns read, by the reference attribute
   * whose record they are on; absent when it has none.
   */
  related?: Record<string, RelatedRead>
}

/** One referenced record's fields as a row read them. */
export type RelatedRead = {
  /** Identity key → the cell as read (not yet normalised). */
  keys: Partial<Record<CoreIdentityKey, string>>
  /** Identity key → normalised, as the record's creator compares it. */
  identity: Partial<Record<CoreIdentityKey, string>>
  patch: Record<string, ImportCellValue>
  /** The cells that read, for a skipped cell when the record never lands. */
  cells: Array<{ column: number; raw: string }>
}

/** A created day after the import's own. */
export const AFTER_TODAY = 'a day still to come'

/**
 * A staged row with no cells: an import plugin's unit that did not decode,
 * placed under its ordinal so it fails alone. A row staged from a sheet is
 * always padded to the sheet's width, so it is never empty.
 */
export const MALFORMED_ROW =
  'The import plugin sent this row in a shape it could not read'

/**
 * One staged row under the mapping: every mapped cell through the column's
 * spec (`readCell`, the coercer). **Red is a cell,
 * never a row**: a cell that does not read is a
 * skipped cell with its reason, and the row still lands with that value
 * left blank — an identity cell included, in which case the row matches on
 * the keys that remain, or creates. A reference cell is not read here but
 * set aside in `refs`: it names a record, and finding it is a lookup
 * (`withReferences`). The one cell the row cannot exist without is its name:
 * a name cell that does not read is the row's error.
 */
export function readRow(
  cells: ReadonlyArray<string>,
  mapping: Mapping,
  registry: MappingRegistry,
  options: { today?: string } = {},
): ReadRow {
  const out: ReadRow = {
    name: null,
    keys: {},
    patch: {},
    errors: [],
    skippedCells: [],
    refs: [],
    references: [],
  }
  if (cells.length === 0 && mapping.length > 0) {
    const name = mapping.findIndex((t) => t.target === 'name')
    out.errors.push({
      column: Math.max(name, 0),
      raw: '',
      reason: MALFORMED_ROW,
    })
    return out
  }
  mapping.forEach((target, column) => {
    const spec = specFor(target, registry)
    if (spec === null || target.target === 'new' || target.target === 'ledger')
      return
    const raw = cells.at(column) ?? ''
    if (target.target === 'related') {
      readRelated(out, registry, target, column, spec, raw)
      return
    }
    if (spec.type === 'record_reference' || spec.type === 'actor_reference') {
      if (target.target === 'attribute' && raw.trim() !== '')
        out.refs.push({ column, attributeId: target.attributeId, raw })
      return
    }
    const cell = readCell(spec, raw)
    if (!cell.ok) {
      if (target.target === 'name')
        out.errors.push({ column, raw, reason: cell.reason })
      else
        out.skippedCells.push({
          column,
          raw,
          reason: cellReason(spec, cell.reason),
        })
      return
    }
    const value = cell.value
    if (value === null) return
    switch (target.target) {
      case 'created':
        if (typeof value !== 'string') return
        // A record was not made after the day it is imported.
        if (options.today !== undefined && value > options.today)
          out.skippedCells.push({ column, raw, reason: AFTER_TODAY })
        else out.createdAt = value
        return
      case 'name':
        if (typeof value === 'string') out.name = value.trim()
        return
      case 'identity':
        if (typeof value === 'string') out.keys[target.key] = value
        return
      case 'attribute':
        out.patch[target.attributeId] = value
        return
      // A spaces column has no spec, so never reaches here; `spacesOfRow` reads it.
      case 'ignore':
      case 'spaces':
        return
    }
  })
  // A label that maps to nothing files nothing and never stops the row.
  const filing = spacesOfRow(cells, mapping)
  if (filing.spaces.length > 0) out.spaces = filing.spaces
  if (filing.unmapped.length > 0) out.unmappedLabels = filing.unmapped
  // No name column: a person's First and Last name columns make it.
  if (out.name === null) {
    const joined = joinName(
      namePart(out.patch, registry, FIRST_NAME_SLUG),
      namePart(out.patch, registry, LAST_NAME_SLUG),
    )
    if (joined !== '') out.name = joined
  }
  return out
}

/** One `related` cell into the row's fields for that reference's record. */
function readRelated(
  out: ReadRow,
  registry: MappingRegistry,
  target: Extract<Mapping[number], { target: 'related' }>,
  column: number,
  spec: NonNullable<ReturnType<typeof specFor>>,
  raw: string,
): void {
  const cell = readCell(spec, raw)
  if (!cell.ok) {
    out.skippedCells.push({
      column,
      raw,
      reason: cellReason(spec, cell.reason),
      record: referenceName(registry, target.via),
    })
    return
  }
  const value = cell.value
  if (value === null) return
  const related = (out.related ??= {})
  const held = (related[target.via] ??= {
    keys: {},
    identity: {},
    patch: {},
    cells: [],
  })
  held.cells.push({ column, raw })
  if (target.field.kind === 'identity') {
    if (typeof value === 'string') held.keys[target.field.key] = value
    return
  }
  held.patch[target.field.attributeId] = value
}

/** A reference attribute's name, as a related cell's issue names its record. */
function referenceName(registry: MappingRegistry, via: string): string {
  return registry.attributes.find((a) => a.id === via)?.name ?? 'Reference'
}

/** A name part the row read, by the part's slug. */
function namePart(
  patch: ReadRow['patch'],
  registry: MappingRegistry,
  slug: string,
): string | null {
  const attr = registry.attributes.find((a) => a.slug === slug && !a.archived)
  const value = attr ? patch[attr.id] : undefined
  return typeof value === 'string' ? value : null
}

/**
 * A read row with its reference cells looked up: hits join the
 * patch, misses become skipped cells — or the row's errors, for a required
 * reference — and a create-missing miss plans a create.
 */
export function withReferences(
  read: ReadRow,
  columns: ReadonlyMap<number, ReferenceColumn>,
  lookup: ReferenceLookup,
  related: RelatedLookup = EMPTY_RELATED,
): ReadRow {
  if (read.refs.length === 0 && read.related === undefined) return read
  const refs = read.refs.map((cell) => {
    const values = read.related?.[cell.attributeId]
    return values ? { ...cell, related: relatedValues(values) } : cell
  })
  const out = resolveReferenceCells(refs, columns, lookup, related)
  // A field whose reference found no record and plans none has nowhere to land.
  const landed = new Set(out.references.map((r) => r.attributeId))
  const stranded: Array<ImportCellIssue> = []
  for (const [via, values] of Object.entries(read.related ?? {})) {
    if (landed.has(via)) continue
    const column = [...columns.values()].find((c) => c.attributeId === via)
    const record =
      column?.type === 'record' ? column.target?.singular : undefined
    for (const cell of values.cells)
      stranded.push({
        column: cell.column,
        raw: cell.raw,
        reason: `no ${(record ?? 'record').toLowerCase()} on this row`,
        ...(record !== undefined ? { record } : {}),
      })
  }
  return {
    ...read,
    patch: { ...read.patch, ...out.patch },
    errors: [...read.errors, ...out.errors],
    skippedCells: [...read.skippedCells, ...out.skippedCells, ...stranded].sort(
      (a, b) => a.column - b.column,
    ),
    refs: [],
    references: [...read.references, ...out.references],
  }
}

const EMPTY_RELATED: RelatedLookup = { byKey: new Map(), keyed: new Map() }

function relatedValues(read: RelatedRead): RelatedValues {
  return { patch: read.patch, identity: read.identity }
}

/**
 * A row with no name takes the name of the record `attributeId` found or
 * plans: a deal is named for its company. A row with a name keeps it.
 */
export function nameFromReference(
  read: ReadRow,
  attributeId: string | undefined,
): ReadRow {
  if (read.name !== null || attributeId === undefined) return read
  const ref = read.references.find((r) => r.attributeId === attributeId)
  if (!ref || ref.to === 'member' || ref.name.trim() === '') return read
  return { ...read, name: ref.name.trim() }
}

// ---------------------------------------------------------------------------
// The batch
// ---------------------------------------------------------------------------

/** What the identity lookup said about a row that reads. */
export type Resolved =
  | {
      verdict: 'attach'
      entityId: string
      matchedOn: { kind: CoreIdentityKey | 'name'; value: string }
    }
  /** `sharedName`: records the row's name belongs to, when more than one. */
  | { verdict: 'create'; sharedName?: number }
  | { verdict: 'refused'; reason: string }

export type RowInput = {
  rowNum: number
  read: ReadRow
  /** Identity key → normalised value, exactly what the creator compares on. */
  identity: Partial<Record<CoreIdentityKey, string>>
  /** Null when the row did not read — it was never looked up. */
  resolved: Resolved | null
}

export type PlannedRow = { rowNum: number; plan: RowPlan }

/**
 * Every row's plan. A row whose name cell does not read, or that its
 * creator would refuse (no name and no key for the resolver, no name for
 * the other two), is `no-land` — the only way a row fails; any other bad
 * cell is already a skipped cell on a row that lands. The rest are `attach` or `create` as the lookup
 * said — until two of them claim one identity key (transitively: a shares a
 * domain with b, b an email with c). Inside such a group, a row whose name
 * normalises the same as an earlier row's merges into it silently; if more
 * than one distinct name is left, those rows `collide` and wait on a
 * decision.
 */
export function planRows(
  rows: ReadonlyArray<RowInput>,
  creator: ImportCreator,
  nameColumn: number,
): Array<PlannedRow> {
  const planned: Array<PlannedRow> = rows.map((row) => {
    const base: RowPlan = {
      verdict: 'create',
      creator,
      name: row.read.name,
      patch: row.read.patch,
      identity: row.identity,
      errors: [],
      skippedCells: row.read.skippedCells,
      ...(row.read.references.length > 0
        ? { references: row.read.references }
        : {}),
      ...(row.read.spaces ? { spaces: row.read.spaces } : {}),
      ...(row.read.unmappedLabels
        ? { unmappedLabels: row.read.unmappedLabels }
        : {}),
      ...(row.read.createdAt !== undefined
        ? { createdAt: row.read.createdAt }
        : {}),
    }
    if (row.read.errors.length > 0 || row.resolved === null)
      return {
        rowNum: row.rowNum,
        plan: { ...base, verdict: 'no-land', errors: row.read.errors },
      }
    const resolved = row.resolved
    switch (resolved.verdict) {
      case 'refused':
        return {
          rowNum: row.rowNum,
          plan: {
            ...base,
            verdict: 'no-land',
            errors: [{ column: nameColumn, raw: '', reason: resolved.reason }],
          },
        }
      case 'attach':
        return {
          rowNum: row.rowNum,
          plan: {
            ...base,
            verdict: 'attach',
            entityId: resolved.entityId,
            matchedOn: resolved.matchedOn,
            ...(resolved.matchedOn.kind === 'name'
              ? { nameMatch: resolved.entityId }
              : {}),
          },
        }
      case 'create':
        return {
          rowNum: row.rowNum,
          plan:
            resolved.sharedName === undefined
              ? base
              : { ...base, sharedName: resolved.sharedName },
        }
    }
  })
  for (const group of identityGroups(planned)) markGroup(group)
  return assignCreates(planned)
}

// ---------------------------------------------------------------------------
// Secondary creates
// ---------------------------------------------------------------------------

/** 0: lands now; 1: waits on a decision; null: never carries a create. */
function carryRank(verdict: ImportVerdict): number | null {
  if (LANDS.has(verdict)) return 0
  if (verdict === 'collide') return 1
  return null
}

/** The plan of the record a create-missing reference makes. */
function secondaryPlan(
  ref: Extract<ImportReference, { to: 'create' }>,
  createdAt: string | undefined,
): RowPlan {
  return {
    verdict: 'create',
    creator: ref.creator,
    name: ref.createName,
    patch: ref.patch ?? {},
    identity: ref.identity,
    errors: [],
    skippedCells: [],
    ...(createdAt !== undefined ? { createdAt } : {}),
  }
}

/**
 * Which row carries each secondary create. Every create-missing
 * reference names its create by `key`; the first row naming it that lands
 * (else the first still waiting on a decision) carries it on `alsoCreates`,
 * so two rows naming one missing company plan one create, and the commit
 * makes it before either reference. Recomputed whole from the references
 * every time — after a decision too, so a carrier that is skipped hands its
 * creates to the next row that needs them rather than stranding them.
 */
export function assignCreates(
  rows: ReadonlyArray<PlannedRow>,
): Array<PlannedRow> {
  const carrier = new Map<
    string,
    { rank: number; rowNum: number; entry: ImportAlsoCreate }
  >()
  for (const row of rows) {
    const rank = carryRank(row.plan.verdict)
    if (rank === null) continue
    for (const ref of row.plan.references ?? []) {
      if (ref.to !== 'create') continue
      const held = carrier.get(ref.key)
      if (
        held &&
        (held.rank < rank || (held.rank === rank && held.rowNum < row.rowNum))
      )
        continue
      carrier.set(ref.key, {
        rank,
        rowNum: row.rowNum,
        entry: {
          key: ref.key,
          column: ref.column,
          attributeId: ref.attributeId,
          objectId: ref.objectId,
          plan: secondaryPlan(ref, row.plan.createdAt),
        },
      })
    }
  }
  const byRow = new Map<number, Array<ImportAlsoCreate>>()
  for (const c of carrier.values())
    byRow.set(c.rowNum, [...(byRow.get(c.rowNum) ?? []), c.entry])
  return rows.map((row) => {
    const rest = withoutCreates(row.plan)
    const carried = byRow.get(row.rowNum)
    if (!carried) return { rowNum: row.rowNum, plan: rest }
    carried.sort((a, b) => a.column - b.column || a.key.localeCompare(b.key))
    return { rowNum: row.rowNum, plan: { ...rest, alsoCreates: carried } }
  })
}

/** The plan with `alsoCreates` taken off — absent, never `undefined`. */
function withoutCreates(plan: RowPlan): RowPlan {
  const out: RowPlan = { ...plan }
  delete out.alsoCreates
  return out
}

/**
 * The landing rows that share an identity key, transitively, in row order —
 * only groups of two or more. Union-find over `kind:value`.
 */
function identityGroups(
  planned: ReadonlyArray<PlannedRow>,
): Array<Array<PlannedRow>> {
  const parent = planned.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const holder = new Map<string, number>()
  planned.forEach((row, i) => {
    if (row.plan.verdict === 'no-land') return
    for (const [kind, value] of Object.entries(row.plan.identity)) {
      const claim = `${kind}:${value}`
      const first = holder.get(claim)
      if (first === undefined) holder.set(claim, i)
      else parent[find(i)] = find(first)
    }
  })
  const groups = new Map<number, Array<PlannedRow>>()
  planned.forEach((row, i) => {
    if (row.plan.verdict === 'no-land') return
    const root = find(i)
    groups.set(root, [...(groups.get(root) ?? []), row])
  })
  return [...groups.values()].filter((g) => g.length > 1)
}

function nameKey(name: string | null): string {
  return name === null ? '' : normalizeName(name)
}

/** Same name → merge into the first; two or more names left → collide. */
function markGroup(group: Array<PlannedRow>): void {
  const reps: Array<PlannedRow> = []
  for (const row of group) {
    const same = reps.find(
      (r) => nameKey(r.plan.name) === nameKey(row.plan.name),
    )
    if (same) {
      row.plan = { ...row.plan, verdict: 'merged', mergedInto: same.rowNum }
      continue
    }
    reps.push(row)
  }
  if (reps.length < 2) return
  for (const rep of reps) {
    rep.plan = {
      ...rep.plan,
      verdict: 'collide',
      collidesWith: reps.filter((r) => r !== rep).map((r) => r.rowNum),
    }
  }
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** The rows of the collision `rowNum` belongs to, lowest first; empty when none. */
export function collisionMembers(
  rows: ReadonlyArray<PlannedRow>,
  rowNum: number,
): Array<number> {
  const anchor = rows.find((r) => r.rowNum === rowNum)
  const others = anchor?.plan.collidesWith
  if (!anchor || !others) return []
  return [rowNum, ...others].sort((a, b) => a - b)
}

/** What the resolver said about a row, before any collision touched it. */
function landedVerdict(plan: RowPlan): ImportVerdict {
  return plan.entityId === undefined ? 'create' : 'attach'
}

/** The plan with `mergedInto` taken off — optional means absent, never `undefined`. */
function unmerged(plan: RowPlan): RowPlan {
  const out: RowPlan = {
    verdict: plan.verdict,
    creator: plan.creator,
    name: plan.name,
    patch: plan.patch,
    identity: plan.identity,
    errors: plan.errors,
    skippedCells: plan.skippedCells,
  }
  if (plan.entityId !== undefined) out.entityId = plan.entityId
  if (plan.matchedOn !== undefined) out.matchedOn = plan.matchedOn
  if (plan.collidesWith !== undefined) out.collidesWith = plan.collidesWith
  if (plan.decision !== undefined) out.decision = plan.decision
  if (plan.references !== undefined) out.references = plan.references
  if (plan.alsoCreates !== undefined) out.alsoCreates = plan.alsoCreates
  if (plan.spaces !== undefined) out.spaces = plan.spaces
  if (plan.unmappedLabels !== undefined)
    out.unmappedLabels = plan.unmappedLabels
  if (plan.createdAt !== undefined) out.createdAt = plan.createdAt
  return out
}

/**
 * A decision on one collision, stored on every row of it. `keep-first`
 * lands the collision's first row (its name, its verdict from the lookup)
 * and folds the others into it; `keep-second` does the same with the second
 * row; `skip-both` lands none of them. A row that had merged silently into
 * one of them follows its row: folded while that row lands or folds,
 * skipped when it is skipped. Returns the rows that changed.
 */
export function applyDecision(
  rows: ReadonlyArray<PlannedRow>,
  rowNum: number,
  decision: CollisionDecision,
): Array<PlannedRow> {
  const members = collisionMembers(rows, rowNum)
  if (members.length < 2) return []
  const kept =
    decision === 'keep-first'
      ? members[0]
      : decision === 'keep-second'
        ? members[1]
        : null
  const changed: Array<PlannedRow> = []
  for (const row of rows) {
    const plan = row.plan
    if (members.includes(row.rowNum)) {
      const base: RowPlan = { ...unmerged(plan), decision }
      const next: RowPlan =
        kept === null
          ? { ...base, verdict: 'skip' }
          : row.rowNum === kept
            ? { ...base, verdict: landedVerdict(plan) }
            : { ...base, verdict: 'merged', mergedInto: kept }
      changed.push({ rowNum: row.rowNum, plan: next })
      continue
    }
    const into = plan.mergedInto
    if (into !== undefined && members.includes(into)) {
      changed.push({
        rowNum: row.rowNum,
        plan: { ...plan, verdict: kept === null ? 'skip' : 'merged' },
      })
    }
  }
  return changed
}

/**
 * A person's word on a row matched by name: `create` makes a new record
 * after all, `attach` returns it to the record of that name. Null when the
 * row has no name match or already does what is asked.
 */
export function overruleNameMatch(
  plan: RowPlan,
  verdict: 'attach' | 'create',
): RowPlan | null {
  const id = plan.nameMatch
  if (id === undefined || plan.verdict === verdict) return null
  if (plan.verdict !== 'attach' && plan.verdict !== 'create') return null
  const rest: RowPlan = { ...plan }
  delete rest.entityId
  delete rest.matchedOn
  delete rest.overruled
  if (verdict === 'create') return { ...rest, verdict, overruled: true }
  return {
    ...rest,
    verdict,
    entityId: id,
    matchedOn: { kind: 'name', value: plan.name ?? '' },
  }
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export type PlanCounts = {
  /** Records created: landing rows that create, plus their secondary creates. */
  create: number
  /** Of `create`, the records a create-missing reference makes. */

  referenceCreates: number
  attach: number
  noLand: number
  collide: number
  merged: number
  skip: number
  /** Cells left out of rows that land. */
  cellsSkipped: number
  total: number
}

/** One verdict's tally — what a `group by verdict` answers. */
export type VerdictTally = {
  verdict: ImportVerdict
  rows: number
  skippedCells: number
  /** Secondary creates the rows carry. */
  alsoCreates: number
}

const LANDS: ReadonlySet<ImportVerdict> = new Set([
  'attach',
  'create',
  'merged',
])

export function countsFrom(tallies: ReadonlyArray<VerdictTally>): PlanCounts {
  const counts: PlanCounts = {
    create: 0,
    referenceCreates: 0,
    attach: 0,
    noLand: 0,
    collide: 0,
    merged: 0,
    skip: 0,
    cellsSkipped: 0,
    total: 0,
  }
  for (const t of tallies) {
    counts.total += t.rows
    if (LANDS.has(t.verdict)) {
      counts.cellsSkipped += t.skippedCells
      counts.create += t.alsoCreates
      counts.referenceCreates += t.alsoCreates
    }
    switch (t.verdict) {
      case 'create':
        counts.create += t.rows
        break
      case 'attach':
        counts.attach += t.rows
        break
      case 'no-land':
        counts.noLand += t.rows
        break
      case 'collide':
        counts.collide += t.rows
        break
      case 'merged':
        counts.merged += t.rows
        break
      case 'skip':
        counts.skip += t.rows
        break
    }
  }
  return counts
}

export function countPlans(plans: ReadonlyArray<RowPlan>): PlanCounts {
  return countsFrom(
    plans.map((p) => ({
      verdict: p.verdict,
      rows: 1,
      skippedCells: p.skippedCells.length,
      alsoCreates: p.alsoCreates?.length ?? 0,
    })),
  )
}

/** The rows a commit writes a record for — a merged row lands on another's. */
export function landingRows(counts: PlanCounts): number {
  return counts.create + counts.attach
}

/** A collision nobody has decided keeps the batch from committing. */
export function awaitingDecision(counts: PlanCounts): boolean {
  return counts.collide > 0
}

/** The records one referenced object gets from a batch's references. */
export type ObjectCount = { plural: string; create: number; attach: number }

/**
 * The page title: `2,141 create · 12 attach · 3 will not land · 2 collide.`
 * With `objects`, the records a row's references make or attach are counted
 * by object after the row's own, each attach only when there is one:
 * `2,141 deals create · 2,098 companies create · 43 attach · 1,290 people
 * create.` The rows' own count leaves out the secondary creates the
 * objects count. Counts group thousands as the Commit button's does.
 */
export function verdictSentence(
  counts: PlanCounts,
  objects?: { plural: string; related: ReadonlyArray<ObjectCount> },
): string {
  const n = (count: number) => count.toLocaleString('en-US')
  const related = objects?.related ?? []
  if (objects === undefined || related.length === 0) {
    const parts = [`${n(counts.create)} create`, `${n(counts.attach)} attach`]
    if (counts.noLand > 0) parts.push(`${n(counts.noLand)} will not land`)
    if (counts.collide > 0) parts.push(`${n(counts.collide)} collide`)
    return `${parts.join(' · ')}.`
  }
  const object = (plural: string, create: number, attach: number) => {
    const out = [`${n(create)} ${plural.toLowerCase()} create`]
    if (attach > 0) out.push(`${n(attach)} attach`)
    return out
  }
  const parts = [
    ...object(
      objects.plural,
      counts.create - counts.referenceCreates,
      counts.attach,
    ),
    ...related.flatMap((o) => object(o.plural, o.create, o.attach)),
  ]
  if (counts.noLand > 0) parts.push(`${n(counts.noLand)} will not land`)
  if (counts.collide > 0) parts.push(`${n(counts.collide)} collide`)
  return `${parts.join(' · ')}.`
}

/** The column as a person reads it: its header, else its letter. */
function headerOf(column: number, headers: ReadonlyArray<string> | null) {
  const h = headers?.at(column)?.trim() ?? ''
  return h === '' ? columnLetter(column) : h
}

/**
 * The first skipped cell, named: `Raise "TBD" skipped · not money`, with a
 * count when there are more. Empty when nothing was skipped.
 */
function skippedText(
  plan: RowPlan,
  headers: ReadonlyArray<string> | null,
): string {
  const first = plan.skippedCells.at(0)
  if (!first) return ''
  const more =
    plan.skippedCells.length > 1
      ? ` · +${plan.skippedCells.length - 1} more`
      : ''
  const raw = first.raw.trim()
  const shown = raw.length > 24 ? `${raw.slice(0, 23)}…` : raw
  return `${issueColumn(first, headers)} "${shown}" skipped · ${first.reason}${more}`
}

/** A cell's column as a why lane names it: `Company › Website` for a related cell. */
function issueColumn(
  issue: ImportCellIssue,
  headers: ReadonlyArray<string> | null,
): string {
  const header = headerOf(issue.column, headers)
  return issue.record === undefined ? header : `${issue.record} › ${header}`
}

const KEY_LABELS: Record<CoreIdentityKey, string> = {
  domain: 'domain',
  email: 'email',
  linkedin: 'linkedin',
}

function firstKey(
  identity: Partial<Record<CoreIdentityKey, string>>,
): string | null {
  const entry = Object.entries(identity).at(0)
  return entry ? `${entry[0]} ${entry[1]}` : null
}

/**
 * The row's why lane — data, not policy: the key that matched, the key
 * that is new, the cell that did not read, the row it folds into. It names
 * the creator whenever that is not the resolver.
 */
export function whyOf(
  plan: RowPlan,
  headers: ReadonlyArray<string> | null,
): string {
  const skipped = skippedText(plan, headers)
  const via =
    plan.creator === 'resolveEntity' ? '' : ` · ${CREATOR_LABELS[plan.creator]}`
  switch (plan.verdict) {
    case 'no-land': {
      const e = plan.errors.at(0)
      if (!e) return 'does not read'
      const more =
        plan.errors.length > 1 ? ` · +${plan.errors.length - 1} more` : ''
      const column = columnName(e.column, headers)
      return `${e.record === undefined ? column : `${e.record} › ${column}`}: ${e.reason}${more}`
    }
    case 'attach': {
      const on = plan.matchedOn
      const key = !on
        ? 'matched'
        : on.kind === 'name'
          ? 'matched by name'
          : `${KEY_LABELS[on.kind]} ${on.value}`
      return skipped ? `${key} · ${skipped}` : key
    }
    case 'create': {
      if (skipped) return `${skipped}${via}`
      const key = firstKey(plan.identity)
      if (key) return `new ${key}${via}`
      if (plan.overruled) return `new · not the record of that name${via}`
      if (plan.sharedName !== undefined)
        return `new · ${String(plan.sharedName)} records share the name${via}`
      return `new · name only${via}`
    }
    case 'collide':
      return `${firstKey(plan.identity) ?? 'same key'} · also row ${(plan.collidesWith ?? []).join(', ')}`
    case 'merged':
      return `${firstKey(plan.identity) ?? 'same key'} · folds into row ${plan.mergedInto ?? ''}`
    case 'skip':
      return `${firstKey(plan.identity) ?? 'same key'} · skipped`
  }
}

/**
 * A secondary create's why lane: `new · from row 12's Company column`, with
 * the key it is born on when the cell read as one.
 */
export function alsoCreateWhy(
  carrierRow: number,
  entry: ImportAlsoCreate,
  headers: ReadonlyArray<string> | null,
): string {
  const key = firstKey(entry.plan.identity)
  return `${key ? `new ${key}` : 'new'} · from row ${carrierRow}'s ${headerOf(entry.column, headers)} column`
}

/**
 * What a row's references land on, for the what-lands lane: `→ Ohmium`,
 * with a count when there are more. Empty when the row has none.
 */
export function referenceLands(plan: RowPlan): string {
  const refs = plan.references ?? []
  const first = refs.at(0)
  if (!first) return ''
  return `→ ${first.name}${refs.length > 1 ? ` +${refs.length - 1}` : ''}`
}
