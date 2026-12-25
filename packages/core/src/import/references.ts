import {
  normalizeDomain,
  normalizeEmail,
  normalizeLinkedin,
} from '@spaces/sdk/identity'
import { CORE_IDENTITY_KEYS } from '../attributes/registry'
import type { CoreIdentityKey, ObjectKind } from '../attributes/registry'
import type {
  ImportCellIssue,
  ImportCellValue,
  ImportCreator,
  ImportReference,
  RelatedValues,
} from '@spaces/db/schema/import'

/**
 * **Reference cells** — the pure half of matching a `record_reference` or
 * `actor_reference` cell to what it names. The lookups are the database
 * half's; what a cell reads as, what an outcome is called in the why lane,
 * and what an outcome does to the row are decided here.
 *
 * **Exact only, on purpose.** A cell finds a record by an identity key it
 * normalises as, or by a name alias that equals it once trimmed, collapsed
 * and lowercased — never by similarity. A near-match is a skipped cell the
 * operator fixes in the sheet: silently attaching a deal to the wrong
 * company is worse than a row that lands without one, and the fuzzy lane
 * already exists where it belongs — as a suggestion, never an attach
 * (deterministic auto, probabilistic suggest).

 */
export type { ImportReference }

/** A mapped reference column, as the plan reads it. */
export type ReferenceColumn =
  | {
      type: 'record'
      column: number
      attributeId: string
      multi: boolean
      /** The registry marks it required: an unresolved cell stops the row. */
      required: boolean
      createMissing: boolean
      /** The referenced object; null when it is archived or gone. */
      target: {
        objectId: string
        kind: ObjectKind | null
        singular: string
        plural: string
        identityKeys: ReadonlyArray<CoreIdentityKey>
        creator: ImportCreator
      } | null
    }
  | {
      type: 'member'
      column: number
      attributeId: string
      required: boolean
    }

/** What one reference cell found. */
export type ReferenceOutcome =
  /** `byName` when the cell found it by name, not by an identity key. */
  | { status: 'found'; entityId: string; name: string; byName?: true }
  | { status: 'member'; userId: string; name: string }
  /** Two or more records answer to the name; their names, sorted. */
  | { status: 'ambiguous'; names: Array<string> }
  /** Nothing answers; the identity the cell read as, when it read as one. */
  | {
      status: 'missing'
      identity: { kind: CoreIdentityKey; value: string } | null
    }
  /** A member cell naming a name more than one member has; how many. */
  | { status: 'shared-name'; count: number }
  /** A member cell naming two or more members; a member field takes one. */
  | { status: 'several-members'; names: Array<string> }
  | { status: 'no-target' }

/** Column → the cell's `referenceKey` → its outcome. */
export type ReferenceLookup = ReadonlyMap<
  number,
  ReadonlyMap<string, ReferenceOutcome>
>

/**
 * What the identity keys `related` columns give a referenced record found.
 * `byKey`: reference attribute id → `kind:valueNorm` → the live record that
 * holds it. `keyed`: for each record a reference cell found by name, the
 * identity key kinds it already holds.
 */
export type RelatedLookup = {
  byKey: ReadonlyMap<
    string,
    ReadonlyMap<string, { entityId: string; name: string }>
  >
  keyed: ReadonlyMap<string, ReadonlySet<CoreIdentityKey>>
}

/** The claim a related identity key is looked up under. */
export function relatedClaim(kind: CoreIdentityKey, valueNorm: string): string {
  return `${kind}:${valueNorm}`
}

/**
 * The one form a reference cell is compared in: whitespace collapsed,
 * trimmed, lowercased — and nothing else. Not `normalizeName`, which drops
 * legal suffixes and punctuation for the fuzzy sweep: under it `Acme Inc`
 * and `Acme Labs` are one name, which is exactly the coin flip this refuses.
 */
export function referenceKey(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * The identity key a reference cell reads as, if any — one, chosen by the
 * cell's shape and offered only when the referenced object carries that
 * key: a LinkedIn URL, else an address (anything with an `@`),
 * else a domain (a single token that has a registrable domain). A company
 * name has spaces or no public suffix, so it reads as none of them.
 */
export function cellIdentityKind(
  raw: string,
  keys: ReadonlyArray<CoreIdentityKey>,
): CoreIdentityKey | null {
  const s = raw.trim()
  const has = (k: CoreIdentityKey) => keys.includes(k)
  if (has('linkedin') && normalizeLinkedin(s) !== null) return 'linkedin'
  if (s.includes('@'))
    return has('email') && normalizeEmail(s) !== null ? 'email' : null
  if (has('domain') && !/\s/.test(s) && normalizeDomain(s) !== null)
    return 'domain'
  return null
}

/** Names shown in an ambiguous cell's reason before `+N`. */
const NAMES_SHOWN = 3

/**
 * The why lane's words for an outcome: `no such company`, `2 matches: Acme
 * Inc, Acme Labs`, `the field takes one member`. Null when the cell resolved.
 */
export function referenceReason(
  column: ReferenceColumn,
  outcome: ReferenceOutcome,
): string | null {
  switch (outcome.status) {
    case 'found':
    case 'member':
      return null
    case 'ambiguous': {
      const shown = outcome.names.slice(0, NAMES_SHOWN).join(', ')
      const more =
        outcome.names.length > NAMES_SHOWN
          ? ` +${outcome.names.length - NAMES_SHOWN}`
          : ''
      return `${outcome.names.length} matches: ${shown}${more}`
    }
    case 'missing':
      return column.type === 'member'
        ? 'no such member'
        : `no such ${(column.target?.singular ?? 'record').toLowerCase()}`
    case 'shared-name':
      return `${String(outcome.count)} members share the name — use the email`
    case 'several-members':
      return `the field takes one member, not ${String(outcome.names.length)}`
    case 'no-target':
      return 'its object is archived'
  }
}

/** A workspace member as a member cell is matched against. */
export type ImportMember = { id: string; name: string; email: string }

/** The members a cell names whole: by address, else by name. */
function membersNamed(
  key: string,
  members: ReadonlyArray<ImportMember>,
): Array<ImportMember> {
  if (key.includes('@'))
    return members.filter((m) => referenceKey(m.email) === key)
  return members.filter((m) => referenceKey(m.name) === key)
}

/** How an old tool joins two people in one cell. */
const MEMBER_SEPARATOR = /\s*[,;&/]\s*|\s+and\s+/i

/**
 * A member cell: an address, matched exactly but for case, or a name, matched
 * exactly but for case and spacing. A name two members share answers
 * neither. A cell that names no one whole but splits into two or more
 * members (`Kabir Rao, Meera Pillai`) is refused, naming them: the field
 * takes one, and picking the first would be a guess.
 */
export function matchMember(
  raw: string,
  members: ReadonlyArray<ImportMember>,
): ReferenceOutcome {
  const key = referenceKey(raw)
  const whole = membersNamed(key, members)
  const only = whole.length === 1 ? whole.at(0) : undefined
  if (only) return { status: 'member', userId: only.id, name: only.name }
  if (whole.length > 1) return { status: 'shared-name', count: whole.length }
  const parts = key.split(MEMBER_SEPARATOR).filter((p) => p !== '')
  const named = parts.map((p) => membersNamed(p, members))
  if (parts.length > 1 && named.every((hits) => hits.length > 0))
    return {
      status: 'several-members',
      names: named.map((hits) => hits.at(0)?.name ?? ''),
    }
  return { status: 'missing', identity: null }
}

/**
 * One non-blank reference cell of a row, waiting on its lookup, with the
 * fields the row's `related` columns give the record it names.
 */
export type ReferenceCell = {
  column: number
  attributeId: string
  raw: string
  related?: RelatedValues
}

/** The batch-wide key of a secondary create: one per object and name (or key). */
export function createKey(
  objectId: string,
  raw: string,
  identity: { kind: CoreIdentityKey; value: string } | null,
): string {
  return identity
    ? `${objectId}|${identity.kind}:${identity.value}`
    : `${objectId}|name:${referenceKey(raw)}`
}

export type ReferenceResult = {
  patch: Record<string, ImportCellValue>
  references: Array<ImportReference>
  /** Unresolved cells of a required reference — the row does not land. */
  errors: Array<ImportCellIssue>
  skippedCells: Array<ImportCellIssue>
}

/**
 * A row's reference cells through their lookups. A hit writes the record's
 * id (in an array on a multi reference) or the member's id into the patch
 * and is named in `references`; a miss on a create-missing column plans a
 * create; anything else is a **skipped cell** and the row lands without it —
 * unless the registry marks the reference required, when it is the row's
 * error, naming the cell.
 */
export function resolveReferenceCells(
  cells: ReadonlyArray<ReferenceCell>,
  columns: ReadonlyMap<number, ReferenceColumn>,
  lookup: ReferenceLookup,
  related: RelatedLookup = { byKey: new Map(), keyed: new Map() },
): ReferenceResult {
  const out: ReferenceResult = {
    patch: {},
    references: [],
    errors: [],
    skippedCells: [],
  }
  for (const cell of cells) {
    const column = columns.get(cell.column)
    if (!column) continue
    const values = cell.related
    const outcome = relatedOutcome(
      cell,
      lookup.get(cell.column)?.get(referenceKey(cell.raw)) ?? {
        status: 'missing',
        identity: null,
      },
      related,
    )
    const base = { column: cell.column, attributeId: cell.attributeId }
    if (outcome.status === 'found') {
      out.patch[cell.attributeId] =
        column.type === 'record' && column.multi
          ? [outcome.entityId]
          : outcome.entityId
      out.references.push({
        ...base,
        to: 'record',
        entityId: outcome.entityId,
        name: outcome.name,
        ...(values && hasValues(values) ? { fill: values } : {}),
      })
      continue
    }
    if (outcome.status === 'member') {
      out.patch[cell.attributeId] = outcome.userId
      out.references.push({
        ...base,
        to: 'member',
        userId: outcome.userId,
        name: outcome.name,
      })
      continue
    }
    if (
      outcome.status === 'missing' &&
      column.type === 'record' &&
      column.createMissing &&
      column.target
    ) {
      const target = column.target
      const name = cell.raw.trim()
      // The row's own keys for the record come first; the cell's, if it
      // reads as one, joins them.
      const identity: Partial<Record<CoreIdentityKey, string>> = {
        ...(outcome.identity
          ? { [outcome.identity.kind]: outcome.identity.value }
          : {}),
        ...values?.identity,
      }
      const keyed = firstClaim(values?.identity ?? {}) ?? outcome.identity
      out.references.push({
        ...base,
        to: 'create',
        key: createKey(target.objectId, cell.raw, keyed),
        name,
        objectId: target.objectId,
        creator: target.creator,
        // The resolver births on a key alone; the other two need a name.
        createName:
          outcome.identity && target.creator === 'resolveEntity' ? null : name,
        identity,
        ...(values && Object.keys(values.patch).length > 0
          ? { patch: values.patch }
          : {}),
      })
      continue
    }
    const reason = referenceReason(column, outcome) ?? 'not found'
    if (column.required)
      out.errors.push({
        column: cell.column,
        raw: cell.raw,
        reason: `"${cell.raw.trim()}" · ${reason}`,
      })
    else out.skippedCells.push({ column: cell.column, raw: cell.raw, reason })
  }
  return out
}

function hasValues(values: RelatedValues): boolean {
  return (
    Object.keys(values.patch).length > 0 ||
    Object.keys(values.identity).length > 0
  )
}

/** The first identity key the row gives, in the keys' own order. */
function firstClaim(
  identity: Partial<Record<CoreIdentityKey, string>>,
): { kind: CoreIdentityKey; value: string } | null {
  for (const kind of CORE_IDENTITY_KEYS) {
    const value = identity[kind]
    if (value !== undefined) return { kind, value }
  }
  return null
}

/**
 * A reference cell's outcome once the row's own identity keys for the
 * record are heard: a record holding one of them is the record, whatever
 * the cell says, as the resolver would find it. Otherwise the cell's own
 * outcome stands, except that a record it found by name which already holds
 * a different key of a kind the row gives is another record: missing.
 */
function relatedOutcome(
  cell: ReferenceCell,
  outcome: ReferenceOutcome,
  related: RelatedLookup,
): ReferenceOutcome {
  const identity = cell.related?.identity
  if (identity === undefined) return outcome
  const held = related.byKey.get(cell.attributeId)
  for (const kind of CORE_IDENTITY_KEYS) {
    const value = identity[kind]
    if (value === undefined) continue
    const hit = held?.get(relatedClaim(kind, value))
    if (hit) return { status: 'found', entityId: hit.entityId, name: hit.name }
  }
  if (outcome.status !== 'found' || outcome.byName !== true) return outcome
  const kinds = related.keyed.get(outcome.entityId)
  const other = CORE_IDENTITY_KEYS.some(
    (k) => identity[k] !== undefined && kinds?.has(k) === true,
  )
  return other ? { status: 'missing', identity: null } : outcome
}

/**
 * The count a mapping head shows for a reference column: cells found, of the
 * non-blank cells, and the ones that were not with their reasons. On a
 * create-missing column a miss is a planned create, not a failure.
 */
export type ReferenceSummary = {
  found: number
  total: number
  failures: Array<{ row: number; raw: string; reason: string }>
}

export function summarizeReferences(
  column: ReferenceColumn,
  values: ReadonlyArray<string>,
  outcomes: ReadonlyMap<string, ReferenceOutcome>,
): ReferenceSummary {
  const out: ReferenceSummary = { found: 0, total: 0, failures: [] }
  values.forEach((raw, row) => {
    if (raw.trim() === '') return
    out.total += 1
    const outcome: ReferenceOutcome = outcomes.get(referenceKey(raw)) ?? {
      status: 'missing',
      identity: null,
    }
    if (outcome.status === 'found' || outcome.status === 'member') {
      out.found += 1
      return
    }
    if (
      outcome.status === 'missing' &&
      column.type === 'record' &&
      column.createMissing &&
      column.target
    )
      return
    out.failures.push({
      row,
      raw,
      reason: `"${raw.trim()}" · ${referenceReason(column, outcome) ?? 'not found'}`,
    })
  })
  return out
}
