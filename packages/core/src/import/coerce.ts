import { splitImportList } from '@spaces/sdk/import-grid'
import { decodeValue, valueValidator } from '../attributes/registry'
import { PHONE_SHAPE, toE164 } from '../attributes/phone'
import type {
  AttributeOptions,
  AttributeType,
  SelectOption,
} from '../attributes/registry'
import {
  normalizeDomain,
  normalizeEmail,
  normalizeLinkedin,
  normalizePhone,
  normalizeUrl,
  registrableDomain,
} from '@spaces/sdk/identity'

/**
 * One spreadsheet cell → one attribute value, or the reason it is not one.
 * Pure: no database, no registry lookup —
 * the caller hands over the attribute's type and options, plus whatever the
 * mapping step declared about the column.
 *
 * The output is the write shape `setValues` takes (`planPatch` validates it
 * with `valueValidator`, and so does the last line of `coerce`): numbers for
 * number/currency/rating, `YYYY-MM-DD` for date, booleans for checkbox,
 * option **ids** for select/status/multi_select, strings for the text-like
 * types. A blank cell is `null` — no value, never a failure and never 0.
 *
 * Refusal is the point. A cell that could mean two things (`03/04/2026`
 * with no declared order), a label that is not an option (`Seed` on a
 * status with no such stage), a placeholder (`TBD`) — each is a reason the
 * mapping table can show beside its row: a silently wrong value is worse
 * than a missing one. Nothing here ever mints an option.
 */

/** Which way round a slashed date reads. Declared in the mapping, never sniffed. */
export type DateOrder = 'dmy' | 'mdy'

/**
 * The attribute's own options plus what the mapping declared about the
 * column. `dateOrder` belongs to the column, not the attribute — two sheets
 * mapped onto one date attribute can disagree — so it rides alongside:
 * `{ ...def.options, dateOrder }`. `valueMap` is the column's value map on
 * a select, status or multi-select: a value (`optionValueKey`) no option's
 * label spells, to the option id it takes or null to leave it empty.
 */
export type CoerceOptions = AttributeOptions & {
  dateOrder?: DateOrder
  valueMap?: Readonly<Record<string, string | null>>
}

export type CoercedValue = string | number | boolean | Array<string>

export type Coercion =
  { ok: true; value: CoercedValue | null } | { ok: false; reason: string }

const accept = (value: CoercedValue | null): Coercion => ({ ok: true, value })
const refuse = (reason: string): Coercion => ({ ok: false, reason })

/** The cell as a reason names it: quoted, and clipped so a paragraph stays a line. */
function quote(raw: string): string {
  const s = raw.trim()
  return `"${s.length > 40 ? `${s.slice(0, 39)}…` : s}"`
}

// ---------------------------------------------------------------------------
// number / currency
// ---------------------------------------------------------------------------

/**
 * The currency marks a money cell is written with. Symbols (optionally
 * prefixed, `US$`, `S$`, `HK$`), the rupee's `Rs`, and ISO codes from a known
 * list — not any three letters, or `ABC123` would read as 123.
 */
const ISO_CODES = 'USD|EUR|GBP|INR|JPY|CNY|SGD|AUD|CAD|CHF|HKD|AED|NZD'
const MARK = `(?:[A-Z]{0,2}[$€£¥₹]|Rs\\.?|${ISO_CODES})`
const LEADING_MARK = new RegExp(`^${MARK}\\s*`, 'i')
const TRAILING_MARK = new RegExp(`\\s*${MARK}$`, 'i')

/**
 * Digits with an optional decimal part. The integer part is ungrouped, or
 * grouped in thousands (`1,250,000`), or grouped the Indian way — the last
 * three digits, then pairs (`1,25,000`, `1,00,00,000`). A comma anywhere
 * else (`12,5`) is refused: it is a European decimal as often as a typo.
 */
const AMOUNT = /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+)(?:\.\d+)?$/

function stripSign(s: string): { rest: string; negative: boolean } {
  const m = /^[-−]\s*/.exec(s)
  return m
    ? { rest: s.slice(m[0].length), negative: true }
    : { rest: s, negative: false }
}

/** `(1,250.00)` → -1250, `₹1,25,000` → 125000, `$-400` → -400, `TBD` → null. */
function parseAmount(raw: string): number | null {
  let s = raw.trim().replace(/[\u00a0\u202f]/g, ' ')
  let negative = false
  const paren = /^\((.*)\)$/.exec(s)
  if (paren) {
    negative = true
    s = paren[1].trim()
  }
  const signed = (next: { rest: string; negative: boolean }) => {
    if (next.negative && negative) return false
    negative = negative || next.negative
    s = next.rest
    return true
  }
  if (!signed(stripSign(s))) return null
  s = s.replace(LEADING_MARK, '')
  if (!signed(stripSign(s))) return null
  s = s.replace(TRAILING_MARK, '')
  if (!AMOUNT.test(s)) return null
  const n = Number(s.replaceAll(',', ''))
  if (!Number.isFinite(n)) return null
  return negative && n !== 0 ? -n : n
}

// ---------------------------------------------------------------------------
// date
// ---------------------------------------------------------------------------

const YEAR_FIRST = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/
const YEAR_LAST = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/

function isoDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1) return null
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate()
  if (d > days) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(y).padStart(4, '0')}-${pad(m)}-${pad(d)}`
}

function coerceDate(raw: string, order: DateOrder | undefined): Coercion {
  const s = raw.trim()
  const first = YEAR_FIRST.exec(s)
  if (first) {
    const iso = isoDate(Number(first[1]), Number(first[2]), Number(first[3]))
    return iso ? accept(iso) : refuse(`${quote(raw)} is not a calendar date`)
  }
  const last = YEAR_LAST.exec(s)
  if (!last) return refuse(`${quote(raw)} is not a date`)
  if (last[3].length === 2)
    return refuse(`${quote(raw)} has a two-digit year — write it in full`)
  if (!order)
    return refuse(
      `${quote(raw)} reads two ways — declare day-first or month-first for this column`,
    )
  const [a, b] = [Number(last[1]), Number(last[2])]
  const iso =
    order === 'dmy'
      ? isoDate(Number(last[3]), b, a)
      : isoDate(Number(last[3]), a, b)
  return iso
    ? accept(iso)
    : refuse(
        `${quote(raw)} is not a calendar date read ${order === 'dmy' ? 'day-first' : 'month-first'}`,
      )
}

// ---------------------------------------------------------------------------
// select / status / multi_select
// ---------------------------------------------------------------------------

/** The value map's key for a cell value, or one label of a multi-select cell. */
export const optionValueKey = (s: string): string => s.trim().toLowerCase()

/** A label with case, spaces and punctuation left out: `Pre Lead` is `Pre-lead`. */
const looseKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

type OptionMatch =
  | { kind: 'live'; id: string }
  | { kind: 'archived'; label: string }
  | { kind: 'unknown' }

/**
 * The option a label spells: exactly but for case, else loosely, when one
 * live option alone reads that way. Two live options that read alike
 * loosely match neither.
 */
function matchOption(
  options: ReadonlyArray<SelectOption>,
  label: string,
): OptionMatch {
  const key = optionValueKey(label)
  const hits = options.filter((o) => optionValueKey(o.label) === key)
  const live = hits.find((o) => !o.archived)
  if (live) return { kind: 'live', id: live.id }
  const archived = hits.at(0)
  if (archived) return { kind: 'archived', label: archived.label }
  const loose = looseKey(label)
  const near = options.filter((o) => !o.archived && looseKey(o.label) === loose)
  const only = near.length === 1 ? near.at(0) : undefined
  return loose !== '' && only !== undefined
    ? { kind: 'live', id: only.id }
    : { kind: 'unknown' }
}

/**
 * A label through the option labels, then through the column's value map:
 * a pick there holds for a label no live option spells. `empty` is a label
 * picked to be left empty.
 */
function readOption(
  options: ReadonlyArray<SelectOption>,
  valueMap: Readonly<Record<string, string | null>> | undefined,
  label: string,
): OptionMatch | { kind: 'empty' } {
  const hit = matchOption(options, label)
  const key = optionValueKey(label)
  if (hit.kind === 'live' || !valueMap || !Object.hasOwn(valueMap, key))
    return hit
  const id = valueMap[key]
  if (id === null) return { kind: 'empty' }
  const picked = options.find((o) => o.id === id)
  if (!picked) return { kind: 'unknown' }
  return picked.archived
    ? { kind: 'archived', label: picked.label }
    : { kind: 'live', id: picked.id }
}

function coerceSingleOption(
  options: ReadonlyArray<SelectOption>,
  valueMap: CoerceOptions['valueMap'],
  raw: string,
): Coercion {
  const hit = readOption(options, valueMap, raw)
  if (hit.kind === 'live') return accept(hit.id)
  if (hit.kind === 'empty') return accept(null)
  if (hit.kind === 'archived')
    return refuse(`"${hit.label}" is an archived option — pick a current one`)
  return refuse(`${quote(raw)} is not an option of this attribute`)
}

/** A multi-select cell's labels: a quoted list read whole, else split on commas and semicolons. */
function multiLabels(raw: string): Array<string> {
  return (
    splitImportList(raw) ??
    raw
      .split(/[,;]/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
  )
}

/**
 * A multi-select cell is one label, or several separated by commas or
 * semicolons. The whole cell is tried as one label first, so an option whose
 * label itself holds a comma still matches; a quoted label (`"Health,
 * Wellness",B2B` — how a dialect plugin's list lands) is read whole. Every
 * label must be an option or a pick in the value map: one unknown refuses
 * the cell, naming each unknown, rather than importing the known half and
 * dropping the rest in silence. A label picked to be left empty is dropped.
 */
function coerceMultiOption(
  options: ReadonlyArray<SelectOption>,
  valueMap: CoerceOptions['valueMap'],
  raw: string,
): Coercion {
  const whole = readOption(options, valueMap, raw)
  if (whole.kind === 'live') return accept([whole.id])
  if (whole.kind === 'empty') return accept(null)
  const ids: Array<string> = []
  const unknown: Array<string> = []
  const archived: Array<string> = []
  for (const label of multiLabels(raw)) {
    const hit = readOption(options, valueMap, label)
    if (hit.kind === 'live') {
      if (!ids.includes(hit.id)) ids.push(hit.id)
    } else if (hit.kind === 'archived') archived.push(`"${hit.label}"`)
    else if (hit.kind === 'unknown') unknown.push(quote(label))
  }
  if (unknown.length === 1)
    return refuse(`${unknown[0]} is not an option of this attribute`)
  if (unknown.length > 1)
    return refuse(`${unknown.join(', ')} are not options of this attribute`)
  if (archived.length > 0)
    return refuse(
      `${archived.join(', ')} ${archived.length === 1 ? 'is an archived option' : 'are archived options'} — pick current ones`,
    )
  return accept(ids.length === 0 ? null : ids)
}

/** One distinct value of an option column that no live option spells. */
export type UnreadOptionValue = {
  /** The value map's key (`optionValueKey`). */
  key: string
  /** The value as first spelled in the column. */
  label: string
  /** Rows holding it; a row naming it twice counts once. */
  rows: number
}

/**
 * The values of a select, status or multi-select column that read as no
 * live option by themselves, the value map aside — what the value panel
 * lists, picked or not. Most rows first, then in the column's order. A
 * multi-select cell is split as `coerce` splits it.
 */
export function unreadOptionValues(
  type: AttributeType,
  options: AttributeOptions,
  rawValues: ReadonlyArray<string | null>,
): Array<UnreadOptionValue> {
  if (type !== 'select' && type !== 'status' && type !== 'multi_select')
    return []
  const all = options.options ?? []
  const out = new Map<string, UnreadOptionValue>()
  for (const raw of rawValues) {
    if (raw === null || raw.trim() === '') continue
    if (matchOption(all, raw).kind === 'live') continue
    const labels = type === 'multi_select' ? multiLabels(raw) : [raw.trim()]
    const seen = new Set<string>()
    for (const label of labels) {
      const key = optionValueKey(label)
      if (key === '' || seen.has(key)) continue
      if (matchOption(all, label).kind === 'live') continue
      seen.add(key)
      const at = out.get(key)
      if (at) at.rows += 1
      else out.set(key, { key, label: label.trim(), rows: 1 })
    }
  }
  // `sort` is stable, so equal counts keep the column's order.
  return [...out.values()].sort((a, b) => b.rows - a.rows)
}

// ---------------------------------------------------------------------------
// the rest
// ---------------------------------------------------------------------------

const TRUE_WORDS = new Set(['yes', 'true', '1'])
const FALSE_WORDS = new Set(['no', 'false', '0'])

function coerceShape(
  type: AttributeType,
  options: CoerceOptions,
  raw: string,
): Coercion {
  const s = raw.trim()
  switch (type) {
    case 'text':
      return accept(s)
    case 'number':
    case 'currency': {
      const n = parseAmount(s)
      return n === null ? refuse(`${quote(raw)} is not a number`) : accept(n)
    }
    case 'rating': {
      const max = options.max ?? 5
      if (!/^\d+(?:\.0+)?$/.test(s))
        return refuse(`${quote(raw)} is not a whole number from 1 to ${max}`)
      const n = Number(s)
      return n >= 1 && n <= max
        ? accept(n)
        : refuse(`${quote(raw)} is outside 1 to ${max}`)
    }
    case 'date':
      return coerceDate(raw, options.dateOrder)
    case 'checkbox': {
      const k = s.toLowerCase()
      if (TRUE_WORDS.has(k)) return accept(true)
      if (FALSE_WORDS.has(k)) return accept(false)
      return refuse(`${quote(raw)} is not yes/no, true/false or 1/0`)
    }
    case 'select':
    case 'status':
      return coerceSingleOption(options.options ?? [], options.valueMap, s)
    case 'multi_select':
      return coerceMultiOption(options.options ?? [], options.valueMap, s)
    case 'domain': {
      // An identity-backed domain refuses free mail, exactly as its
      // validator does; any other domain field takes whatever host it is.
      const norm = options.identityKey
        ? normalizeDomain(s)
        : registrableDomain(s)
      if (norm) return accept(norm)
      return registrableDomain(s)
        ? refuse(`${quote(raw)} is free mail and identifies no record`)
        : refuse(`${quote(raw)} is not a domain`)
    }
    case 'email':
      // Stored as written: `normalizeEmail` is the matching form (it folds
      // gmail's dots and +tags), which is a claim about identity, not the
      // address the person gave.
      return normalizeEmail(s)
        ? accept(s)
        : refuse(`${quote(raw)} is not an email address`)
    case 'url': {
      const url = normalizeUrl(s)
      if (!url) return refuse(`${quote(raw)} is not a web address`)
      if (options.identityKey === 'linkedin' && !normalizeLinkedin(url))
        return refuse(`${quote(raw)} is not a LinkedIn profile or company page`)
      return accept(url)
    }
    case 'phone': {
      // Stored in E.164; a multi phone reads a list cell, one number each.
      const items = options.multi ? (splitImportList(s) ?? [s]) : [s]
      const numbers: Array<string> = []
      for (const item of items) {
        if (item.trim() === '') continue
        const e164 = toE164(item)
        if (e164 === null)
          return refuse(
            normalizePhone(item)
              ? `${quote(item)} has no country code — expected ${PHONE_SHAPE}`
              : `${quote(item)} is not a phone number`,
          )
        numbers.push(e164)
      }
      if (numbers.length === 0) return accept(null)
      return accept(options.multi ? numbers : numbers[0])
    }
    case 'record_reference':
      return refuse(
        'record references are matched to records in the next step, not read from the cell',
      )
    case 'actor_reference':
      return refuse(
        'workspace members are matched in the next step, not read from the cell',
      )
  }
}

/**
 * One cell. `null` or blank is no value. Every accepted value is also run
 * through the registry's own `valueValidator`, so what this answers `ok` is
 * exactly what the one write path will take — length limits, archived
 * options and identity refusals included — and a disagreement surfaces here
 * as a reason instead of as a failed write in the middle of an import.
 */
export function coerce(
  type: AttributeType,
  options: CoerceOptions,
  raw: string | null,
): Coercion {
  if (raw === null || raw.trim() === '') return accept(null)
  const out = coerceShape(type, options, raw)
  if (!out.ok || out.value === null) return out
  const check = decodeValue(valueValidator({ type, options }), out.value)
  if (check.success) return out
  return refuse(`${quote(raw)}: ${check.message}`)
}

export type ColumnFailure = { row: number; raw: string; reason: string }

export type ColumnSummary = {
  /** Non-blank cells that coerced. */
  parsed: number
  /** Non-blank cells — a blank is no value, neither a parse nor a failure. */
  total: number
  /** Each refused cell; `row` is its index in `rawValues`. */
  failures: Array<ColumnFailure>
}

/**
 * The truth about one mapped column — "38 of 40 values parse" — and the rows
 * behind the two that do not. What the mapping step shows per

 * column; `parsed === 0 && total > 0` is the column where nothing parses.
 */
export function summarizeColumn(
  type: AttributeType,
  options: CoerceOptions,
  rawValues: ReadonlyArray<string | null>,
): ColumnSummary {
  const summary: ColumnSummary = { parsed: 0, total: 0, failures: [] }
  rawValues.forEach((raw, row) => {
    if (raw === null || raw.trim() === '') return
    summary.total += 1
    const out = coerce(type, options, raw)
    if (out.ok) summary.parsed += 1
    else summary.failures.push({ row, raw, reason: out.reason })
  })
  return summary
}
