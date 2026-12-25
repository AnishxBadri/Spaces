import { deriveOptionIds } from '../attributes/options'
import {
  CORE_IDENTITY_KEYS,
  slugifyAttributeName,
} from '../attributes/registry'
import type {
  AttributeOptions,
  AttributeType,
  CoreIdentityKey,
  ObjectKind,
} from '../attributes/registry'
import { coerce, summarizeColumn } from './coerce'
import { isNamePart } from '../attributes/person-name'
import { isSpacesHeader } from './spaces'
import type { CoerceOptions, ColumnSummary, Coercion } from './coerce'
import type {
  ColumnTarget,
  ImportDateOrder,
  Mapping,
  RelatedField,
} from '@spaces/db/schema/import'

/**
 * The mapping step's rules. Pure: the caller
 * hands over the target object's registry, and everything the mapping table
 * offers, guesses and refuses is computed from it — which is why a custom
 * object maps with no importer code. The shape itself is declared at the
 * `import_batch.mapping` column and re-exported here.
 */
export type { ColumnTarget, ImportDateOrder, Mapping, RelatedField }

/** What the mapping needs of one attribute row. */
export type MappingAttribute = {
  id: string
  slug: string
  name: string
  type: AttributeType
  options: AttributeOptions
  archived: boolean
}

/**
 * The target object as the mapping sees it: its attributes (archived ones
 * included — the registry is passed whole and filtered here) and its
 * identity keys, which the caller reads through `identityKeysOf`.
 */
export type MappingRegistry = {
  attributes: ReadonlyArray<MappingAttribute>
  identityKeys: ReadonlyArray<CoreIdentityKey>
  /**
   * The object each record reference points at, by the reference
   * attribute's id: what a `related` column may fill. Absent on a registry
   * read without them.
   */
  related?: Readonly<Partial<Record<string, RelatedRegistry>>>
  /**
   * The reference whose record names a row with no name column: a deal
   * takes its company's name. Absent on every other object.
   */
  nameFrom?: string
}

/** A referenced object as a `related` column sees it. */
export type RelatedRegistry = {
  objectId: string
  kind: ObjectKind | null
  singular: string
  plural: string
  attributes: ReadonlyArray<MappingAttribute>
  identityKeys: ReadonlyArray<CoreIdentityKey>
}

/** How an identity key reads in a picker. */
export const IDENTITY_KEY_LABELS: Record<CoreIdentityKey, string> = {
  domain: 'Domain',
  email: 'Email',
  linkedin: 'LinkedIn',
}

// ---------------------------------------------------------------------------
// What is offered
// ---------------------------------------------------------------------------

/**
 * A reference is matched to a record, not read from its cell — `coerce`
 * refuses every cell of these two types for value shape, and the plan finds
 * what the cell names instead (`resolveReferenceCells`).
 */
export function isReferenceType(type: AttributeType): boolean {
  return type === 'record_reference' || type === 'actor_reference'
}

/**
 * The attributes a column may map onto: live, and not the backing attribute
 * of an identity key — a custom object's declared `domain` is offered once,
 * as the identity target it is. References are included.
 */
export function mappableAttributes(
  registry: MappingRegistry,
): Array<MappingAttribute> {
  return registry.attributes.filter(
    (a) => !a.archived && a.options.identityKey === undefined,
  )
}

/**
 * The fields of a referenced record a `related` column may fill: its
 * identity keys and its mappable attributes less the references, which
 * would be a reference of a reference.
 */
export function relatedFields(related: RelatedRegistry): Array<RelatedField> {
  return [
    ...related.identityKeys.map((key): RelatedField => ({
      kind: 'identity',
      key,
    })),
    ...mappableAttributes(related)
      .filter((a) => !isReferenceType(a.type))
      .map((a): RelatedField => ({ kind: 'attribute', attributeId: a.id })),
  ]
}

/** `Company › Domain`: the reference, then the field of its record. */
export function relatedFieldName(
  registry: MappingRegistry,
  via: string,
  field: RelatedField,
): string | null {
  const reference = registry.attributes.find((a) => a.id === via)
  const related = registry.related?.[via]
  if (!reference || !related) return null
  const name =
    field.kind === 'identity'
      ? IDENTITY_KEY_LABELS[field.key]
      : related.attributes.find((a) => a.id === field.attributeId)?.name
  return name === undefined ? null : `${reference.name} › ${name}`
}

/** Whether a referenced object offers the field. */
function relatedOffers(related: RelatedRegistry, field: RelatedField): boolean {
  return relatedFields(related).some((f) =>
    f.kind === 'identity'
      ? field.kind === 'identity' && field.key === f.key
      : field.kind === 'attribute' && field.attributeId === f.attributeId,
  )
}

/**
 * The attribute types a `+ New attribute` may be born as — the type menu in
 * the attribute dialog's order, less the two references. The operator picks
 * one; nothing here infers it from the column.
 */
export const NEW_ATTRIBUTE_TYPES: ReadonlyArray<AttributeType> = [
  'text',
  'number',
  'currency',
  'date',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'rating',
  'url',
  'email',
  'phone',
  'domain',
]

export function isNewAttributeType(value: string): value is AttributeType {
  return NEW_ATTRIBUTE_TYPES.some((t) => t === value)
}

export function isCoreIdentityKey(value: string): value is CoreIdentityKey {
  return CORE_IDENTITY_KEYS.some((k) => k === value)
}

// ---------------------------------------------------------------------------
// Column names
// ---------------------------------------------------------------------------

/** A, B, … Z, AA — a sheet column's letter. */
export function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const r = (n - 1) % 26
    out = String.fromCharCode(65 + r) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/** `A · Company`, or `A` when the sheet has no header row. */
export function columnName(
  index: number,
  headers: ReadonlyArray<string> | null,
): string {
  const h = headers?.at(index)?.trim() ?? ''
  return h === '' ? columnLetter(index) : `${columnLetter(index)} · ${h}`
}

// ---------------------------------------------------------------------------
// Uniqueness
// ---------------------------------------------------------------------------

/**
 * What a target claims: the name, one attribute, one identity key. Two
 * columns never hold one claim. Ignored, not-yet-created and spaces columns
 * claim nothing.
 */
function claimOf(t: ColumnTarget): string | null {
  switch (t.target) {
    case 'name':
      return 'name'
    case 'attribute':
      return `attribute:${t.attributeId}`
    case 'identity':
      return `identity:${t.key}`
    case 'ledger':
      return `ledger:${t.field}`
    case 'created':
      return 'created'
    case 'related':
      return `related:${t.via}:${t.field.kind === 'identity' ? `identity:${t.field.key}` : t.field.attributeId}`
    case 'ignore':
    case 'new':
    case 'spaces':
      return null
  }
}

export type Replaced = { column: number; previous: ColumnTarget }

/**
 * One column takes one target. A target another column already held is
 * taken from it — that column falls back to ignored — and the caller is told
 * which, so it can name what the choice replaced.
 */
export function assignColumn(
  mapping: Mapping,
  column: number,
  target: ColumnTarget,
): { mapping: Mapping; replaced: Array<Replaced> } {
  const claim = claimOf(target)
  const replaced: Array<Replaced> = []
  const next = mapping.map((t, i): ColumnTarget => {
    if (i === column) return target
    if (claim !== null && claimOf(t) === claim) {
      replaced.push({ column: i, previous: t })
      return { target: 'ignore' }
    }
    return t
  })
  return { mapping: next, replaced }
}

/** A stored mapping fitted to the sheet's width: extra columns ignored, missing ones dropped. */
export function fitMapping(mapping: Mapping, columnCount: number): Mapping {
  return Array.from(
    { length: columnCount },
    (_, i): ColumnTarget => mapping.at(i) ?? { target: 'ignore' },
  )
}

// ---------------------------------------------------------------------------
// The guess
// ---------------------------------------------------------------------------

/**
 * The alias table: a header that means a field without spelling it. Each
 * entry names slugs, tried in order and each matched exactly as a header
 * would be — so `Website` finds the domain key only where the object has
 * one, and `Company` is a person's `companies` but a company's name.
 */
const ALIASES: Record<string, ReadonlyArray<string>> = {
  website: ['domain'],
  domains: ['domain'],
  emails: ['email'],
  company: ['companies', 'name'],
  company_name: ['name'],
  deal_name: ['name'],
  person_name: ['name'],
  full_name: ['name'],
  first: ['first_name'],
  given_name: ['first_name'],
  last: ['last_name'],
  surname: ['last_name'],
  family_name: ['last_name'],
  round: ['stage'],
  email_address: ['email'],
  linkedin_url: ['linkedin'],
}

/** The header's slug, or null when it has no letters or digits to match on. */
function headerSlug(header: string): string | null {
  return /[a-z0-9]/i.test(header) ? slugifyAttributeName(header) : null
}

function bySlug(
  slug: string,
  registry: MappingRegistry,
  attributes: ReadonlyArray<MappingAttribute>,
): ColumnTarget | null {
  if (slug === 'name') return { target: 'name' }
  const key = registry.identityKeys.find((k) => k === slug)
  if (key) return { target: 'identity', key }
  const attr = attributes.find((a) => a.slug === slug)
  return attr ? { target: 'attribute', attributeId: attr.id } : null
}

function byName(
  header: string,
  attributes: ReadonlyArray<MappingAttribute>,
): ColumnTarget | null {
  const want = header.trim().toLowerCase()
  const attr = attributes.find((a) => a.name.trim().toLowerCase() === want)
  return attr ? { target: 'attribute', attributeId: attr.id } : null
}

/**
 * The deterministic first guess. Three passes over the headers, each
 * filling only columns still unmapped and never a target already taken:
 * the slugified header against the name, the identity keys and the
 * attribute slugs; then the header against attribute names; then the alias
 * table. Running the passes across all columns before the next one is what
 * lets an exact `Name` column win over a `Company` alias. With `spaces` (the
 * workspace has a live space), a sector-like header still unmapped takes
 * `Spaces`, its label map empty for the caller to fill. Anything left is
 * ignored — never a guess.
 */
export function autoMap(
  headers: ReadonlyArray<string>,
  registry: MappingRegistry,
  options: { spaces: boolean } = { spaces: false },
): Mapping {
  const attributes = mappableAttributes(registry)
  const mapping: Mapping = headers.map(() => ({ target: 'ignore' }))
  const taken = new Set<string>()
  const pass = (guess: (header: string) => ColumnTarget | null) => {
    headers.forEach((header, i) => {
      if (mapping[i].target !== 'ignore') return
      const target = guess(header)
      if (!target) return
      const claim = claimOf(target)
      if (claim === null || taken.has(claim)) return
      taken.add(claim)
      mapping[i] = target
    })
  }
  pass((h) => {
    const slug = headerSlug(h)
    return slug ? bySlug(slug, registry, attributes) : null
  })
  pass((h) => (headerSlug(h) ? byName(h, attributes) : null))
  pass((h) => {
    const slug = headerSlug(h)
    const aliases = slug && Object.hasOwn(ALIASES, slug) ? ALIASES[slug] : []
    for (const alias of aliases) {
      const target = bySlug(alias, registry, attributes)
      if (target && !taken.has(claimOf(target) ?? '')) return target
    }
    return null
  })
  // Spaces claims nothing, so more than one column may take it.
  if (options.spaces)
    headers.forEach((header, i) => {
      if (mapping[i].target === 'ignore' && isSpacesHeader(header))
        mapping[i] = { target: 'spaces', labels: {} }
    })
  return mapping
}

// ---------------------------------------------------------------------------
// Reading a column
// ---------------------------------------------------------------------------

/**
 * How a mapped column's cells are read: a registry type with its options
 * (the name reads as text).
 */
export type ColumnSpec = {
  kind: 'typed'
  type: AttributeType
  options: CoerceOptions
}

const withOrder = (
  options: AttributeOptions,
  dateOrder: ImportDateOrder | undefined,
): CoerceOptions => (dateOrder ? { ...options, dateOrder } : options)

/** The options a not-yet-created select would carry, for reading its column. */
function draftOptions(labels: ReadonlyArray<string>): AttributeOptions {
  const ids = deriveOptionIds([...labels])
  return { options: labels.map((label, i) => ({ id: ids[i], label })) }
}

/**
 * An identity key read the way its write path will read it: `domain` and
 * `linkedin` through the identity-backed validators (free mail refused),
 * `email` as an address.
 */
function identitySpec(key: CoreIdentityKey): ColumnSpec {
  switch (key) {
    case 'domain':
      return { kind: 'typed', type: 'domain', options: { identityKey: key } }
    case 'linkedin':
      return { kind: 'typed', type: 'url', options: { identityKey: key } }
    case 'email':
      return { kind: 'typed', type: 'email', options: {} }
  }
}

export function specFor(
  target: ColumnTarget,
  registry: MappingRegistry,
): ColumnSpec | null {
  switch (target.target) {
    // A ledger column is read by the ledger plan, field by field — not as an attribute.

    case 'ignore':
    case 'ledger':
    case 'spaces':
      return null
    case 'name':
      return { kind: 'typed', type: 'text', options: {} }
    case 'attribute': {
      const attr = registry.attributes.find((a) => a.id === target.attributeId)
      if (!attr) return null
      const options = withOrder(attr.options, target.dateOrder)
      return {
        kind: 'typed',
        type: attr.type,
        options: target.values
          ? { ...options, valueMap: target.values }
          : options,
      }
    }
    case 'identity':
      return identitySpec(target.key)
    case 'created':
      return {
        kind: 'typed',
        type: 'date',
        options: withOrder({}, target.dateOrder),
      }
    case 'related': {
      const related = registry.related?.[target.via]
      if (!related || !relatedOffers(related, target.field)) return null
      const field = target.field
      if (field.kind === 'identity') return identitySpec(field.key)
      const attr = related.attributes.find((a) => a.id === field.attributeId)
      if (!attr) return null
      return {
        kind: 'typed',
        type: attr.type,
        options: withOrder(attr.options, target.dateOrder),
      }
    }
    case 'new':
      return {
        kind: 'typed',
        type: target.type,
        options: withOrder(
          draftOptions(target.options ?? []),
          target.dateOrder,
        ),
      }
  }
}

/**
 * The short word for a cell a column will not read, by type — what a sample
 * cell prints in the mapping grid and what a skipped cell says in the
 * preview's why lane (`Raise "TBD" skipped · not money`).
 */
const SHORT_REFUSAL: Partial<Record<AttributeType, string>> = {
  number: 'not a number',
  currency: 'not money',
  date: 'not a date',
  checkbox: 'not yes/no',
  rating: 'not a rating',
  domain: 'not a domain',
  email: 'not an email',
  url: 'not a url',
  phone: 'not a phone',
  text: 'too long',
}

export function shortRefusal(spec: ColumnSpec): string {
  return SHORT_REFUSAL[spec.type] ?? 'not read'
}

/**
 * A refusal with the cell taken off the front — the cell travels beside it
 * as `raw`, so `"TBD" is not a number` on a currency column reads `not
 * money`, while a refusal that says more than "is not" (`has a two-digit
 * year — write it in full`, `an archived option — pick a current one`)
 * keeps its words.
 */
export function cellReason(spec: ColumnSpec, reason: string): string {
  const rest = reason.replace(/^"[^"]*"\s*:?\s*/, '')
  if (rest.startsWith('is not ')) return shortRefusal(spec)
  const said = rest.replace(/^is /, '')
  return said === '' ? shortRefusal(spec) : said
}

/** One cell through a column's spec. */
export function readCell(spec: ColumnSpec, raw: string | null): Coercion {
  return coerce(spec.type, spec.options, raw)
}

/** `summarizeColumn` for a mapped column — the count its head shows. */
export function summarizeSpec(
  spec: ColumnSpec,
  rawValues: ReadonlyArray<string | null>,
): ColumnSummary {
  return summarizeColumn(spec.type, spec.options, rawValues)
}

/**
 * One value of an option column given its option by hand, or null to leave
 * it empty. Another target is left as it was; the caller checks the value is
 * one the column holds and the option one the attribute offers.
 */
export function pickOptionValue(
  target: ColumnTarget,
  key: string,
  optionId: string | null,
): ColumnTarget {
  if (target.target !== 'attribute') return target
  return { ...target, values: { ...target.values, [key]: optionId } }
}

const OPTION_TYPES: ReadonlySet<AttributeType> = new Set([
  'select',
  'status',
  'multi_select',
])

/** A select, status or multi-select: the types a value map is for. */
export function isOptionType(type: AttributeType): boolean {
  return OPTION_TYPES.has(type)
}

export type ColumnStatus = 'ok' | 'warn' | 'fail'

/**
 * The head's status mark. `fail` when cells will not parse; `warn` when the
 * only refusals are labels that are not options (a choice for the operator,
 * not a broken cell) or when an identity key has blanks (those rows match on
 * name alone); `ok` otherwise. Ignored columns carry none.
 */
export function columnStatus(
  target: ColumnTarget,
  spec: ColumnSpec | null,
  summary: ColumnSummary,
  blanks: number,
): ColumnStatus | null {
  if (spec === null || target.target === 'ignore') return null
  if (summary.failures.length > 0)
    return OPTION_TYPES.has(spec.type) ? 'warn' : 'fail'
  if (target.target === 'identity' && blanks > 0) return 'warn'
  return 'ok'
}

/**
 * The labels a `+ New attribute` select is offered, from the column's
 * values: distinct case-insensitively (first spelling kept), a multi-select
 * cell split on commas and semicolons as `coerce` splits it, in order of
 * first appearance, capped at what the create program takes.
 */
export const MAX_NEW_OPTIONS = 50

export function optionLabelsFrom(
  type: AttributeType,
  rawValues: ReadonlyArray<string | null>,
): Array<string> {
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const raw of rawValues) {
    if (raw === null) continue
    const labels = type === 'multi_select' ? raw.split(/[,;]/) : [raw]
    for (const l of labels) {
      const label = l.trim().slice(0, 60)
      const key = label.toLowerCase()
      if (label === '' || seen.has(key)) continue
      seen.add(key)
      out.push(label)
      if (out.length >= MAX_NEW_OPTIONS) return out
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type MappingProblem = { column: number | null; reason: string }

/**
 * What stops the step from advancing, each with its reason: no name column,
 * two columns on one claim, a column pointing at an attribute or key the
 * object does not offer, and a new attribute still waiting on its confirm.
 */
export function validateMapping(
  mapping: Mapping,
  registry: MappingRegistry,
  headers: ReadonlyArray<string> | null,
): Array<MappingProblem> {
  const problems: Array<MappingProblem> = []
  const offered = new Set(mappableAttributes(registry).map((a) => a.id))
  const name = (i: number) => columnName(i, headers)
  const byClaim = new Map<string, Array<number>>()
  mapping.forEach((t, i) => {
    const claim = claimOf(t)
    if (claim !== null) byClaim.set(claim, [...(byClaim.get(claim) ?? []), i])
    if (t.target === 'attribute' && !offered.has(t.attributeId))
      problems.push({
        column: i,
        reason: `${name(i)} maps to an attribute that is archived or gone`,
      })
    if (
      t.target === 'identity' &&
      !registry.identityKeys.some((k) => k === t.key)
    )
      problems.push({
        column: i,
        reason: `${name(i)} maps to ${t.key}, which does not identify these records`,
      })
    if (t.target === 'new')
      problems.push({
        column: i,
        reason: `${name(i)}: create the new attribute or skip the column`,
      })
    if (t.target === 'related') {
      const problem = relatedProblem(mapping, registry, t)
      if (problem) problems.push({ column: i, reason: `${name(i)} ${problem}` })
    }
  })
  const names = byClaim.get('name') ?? []
  // A person's First and Last name columns make the name.

  const parts = mapping.some(
    (t) =>
      t.target === 'attribute' &&
      registry.attributes.some(
        (a) => a.id === t.attributeId && isNamePart(a.slug),
      ),
  )
  // A deal with no name column takes its company's.
  const nameFrom = registry.nameFrom
  const named =
    nameFrom !== undefined &&
    mapping.some((t) => t.target === 'attribute' && t.attributeId === nameFrom)
  if (names.length === 0 && !parts && !named)
    problems.unshift({ column: null, reason: 'Map one column to the name' })
  for (const [claim, columns] of byClaim) {
    if (columns.length < 2) continue
    const which = columns.map(name).join(' and ')
    problems.push({
      column: columns[1],
      reason:
        claim === 'name'
          ? `Only one column can be the name — ${which} both are`
          : `${which} map to the same field`,
    })
  }
  return problems
}

/**
 * Why a `related` column cannot be read, as the end of a sentence that
 * starts with the column's name; null when it can. A field whose reference
 * no column maps has no record to land on, so it is refused, never dropped.
 */
function relatedProblem(
  mapping: Mapping,
  registry: MappingRegistry,
  t: Extract<ColumnTarget, { target: 'related' }>,
): string | null {
  const reference = registry.attributes.find(
    (a) => a.id === t.via && !a.archived,
  )
  const related = registry.related?.[t.via]
  if (!reference || !related)
    return 'maps to a field of a record this import cannot reach'
  if (!relatedOffers(related, t.field))
    return `maps to a ${related.singular.toLowerCase()} field that is archived or gone`
  const mapped = mapping.some(
    (m) => m.target === 'attribute' && m.attributeId === t.via,
  )
  return mapped
    ? null
    : `fills the ${related.singular.toLowerCase()}, but no column is mapped to ${reference.name}`
}

/** The mapped columns where nothing parses — called out before the step advances. */
export function unparsedColumns(
  mapping: Mapping,
  summaries: ReadonlyArray<ColumnSummary | null>,
  headers: ReadonlyArray<string> | null,
): Array<MappingProblem> {
  const problems: Array<MappingProblem> = []
  mapping.forEach((t, i) => {
    const s = summaries.at(i)
    if (t.target === 'ignore' || !s) return
    if (s.total > 0 && s.parsed === 0)
      problems.push({
        column: i,
        reason: `Nothing in ${columnName(i, headers)} parses — map it elsewhere or skip it`,
      })
  })
  return problems
}
