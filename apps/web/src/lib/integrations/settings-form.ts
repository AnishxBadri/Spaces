import { Option, Schema } from 'effect'
import { plainRecord } from '@spaces/core/json'

/**
 * The settings form a stored manifest becomes: its `settings` JSON Schema
 * decoded into fields, the operator's input checked against them, and the
 * row's `config` merged with what passed.
 * - Four field kinds: string, number (integer or not), boolean, enum of
 *   strings. Any other property — an array, an object, a nullable, a
 *   keyword this module does not check — refuses the whole form, naming the
 *   field, so nothing is rendered badly and nothing is saved that the
 *   plugin's own schema would refuse.
 * - Pure: the route draws from it and the save path validates with it, so
 *   the form and the server agree by construction.
 */

/** What one field holds in the form: text for string, number and enum inputs. */
export type FormValue = string | boolean

/** The form's state, keyed by setting. */
export type FormValues = { [key: string]: FormValue }

type FieldBase = {
  readonly key: string
  readonly label: string
  /** The schema's `description`, shown under the label. */
  readonly hint: string | null
  /** Required with no default: an empty input is refused. */
  readonly required: boolean
}

export type StringField = FieldBase & {
  readonly kind: 'string'
  readonly default: string | null
  readonly minLength: number | null
  readonly maxLength: number | null
  readonly pattern: string | null
  readonly format: 'email' | 'uri' | null
}

export type NumberField = FieldBase & {
  readonly kind: 'number'
  readonly default: number | null
  readonly integer: boolean
  readonly minimum: number | null
  readonly maximum: number | null
  readonly exclusiveMinimum: number | null
  readonly exclusiveMaximum: number | null
}

export type BooleanField = FieldBase & {
  readonly kind: 'boolean'
  readonly default: boolean | null
}

export type EnumField = FieldBase & {
  readonly kind: 'enum'
  readonly default: string | null
  readonly options: ReadonlyArray<string>
}

export type SettingsField = StringField | NumberField | BooleanField | EnumField

export type SettingsForm =
  | { readonly ok: true; readonly fields: ReadonlyArray<SettingsField> }
  | { readonly ok: false; readonly reason: string }

/** A keyword this module does not read refuses the shape. */
const strict = { parseOptions: { onExcessProperty: 'error' } } as const

/** The keywords every field kind may carry beside its own. */
const annotations = {
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
}

const length = Schema.optional(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
)

const readEnum = Schema.decodeUnknownOption(
  Schema.Struct({
    ...annotations,
    type: Schema.optional(Schema.Literal('string')),
    enum: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    default: Schema.optional(Schema.String),
  }).annotate(strict),
)

const readString = Schema.decodeUnknownOption(
  Schema.Struct({
    ...annotations,
    type: Schema.Literal('string'),
    default: Schema.optional(Schema.String),
    minLength: length,
    maxLength: length,
    pattern: Schema.optional(Schema.String),
    format: Schema.optional(Schema.Literals(['email', 'uri'])),
  }).annotate(strict),
)

const bound = Schema.optional(Schema.Finite)

const readNumber = Schema.decodeUnknownOption(
  Schema.Struct({
    ...annotations,
    type: Schema.Literals(['number', 'integer']),
    default: bound,
    minimum: bound,
    maximum: bound,
    exclusiveMinimum: bound,
    exclusiveMaximum: bound,
  }).annotate(strict),
)

const readBoolean = Schema.decodeUnknownOption(
  Schema.Struct({
    ...annotations,
    type: Schema.Literal('boolean'),
    default: Schema.optional(Schema.Boolean),
  }).annotate(strict),
)

// An object with no keys at all. Not an empty strict `Struct`: Effect reads
// `Struct({})` as any value but null and undefined.
const readEmpty = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Never),
)

const readObject = Schema.decodeUnknownOption(
  Schema.Struct({
    ...annotations,
    $schema: Schema.optional(Schema.String),
    type: Schema.Literal('object'),
    properties: Schema.optional(plainRecord(Schema.Unknown)),
    required: Schema.optional(Schema.Array(Schema.String)),
    additionalProperties: Schema.optional(Schema.Literal(false)),
    propertyOrder: Schema.optional(Schema.Array(Schema.String)),
  }).annotate(strict),
)

const readType = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  }),
)

/** `cacheDays` → `Cache days`: the label when the schema gives no title. */
export const labelOf = (key: string): string => {
  const words = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** What a refused property is, for the sentence that names it. */
const describe = (property: unknown): string => {
  const parsed = readType(property)
  if (Option.isNone(parsed)) return 'a schema the form cannot draw'
  const type = parsed.value.type
  const text = typeof type === 'string' ? type : type.join(' or ')
  return `${/^[aeiou]/.test(text) ? 'an' : 'a'} ${text}`
}

const refusal = (key: string, property: unknown): SettingsForm => ({
  ok: false,
  reason: `setting ${key} is ${describe(property)} — the form renders string, number, boolean and enum settings only`,
})

const fieldOf = (
  key: string,
  property: unknown,
  required: boolean,
): SettingsField | null => {
  const asEnum = readEnum(property)
  if (Option.isSome(asEnum)) {
    const p = asEnum.value
    return {
      kind: 'enum',
      key,
      label: p.title ?? labelOf(key),
      hint: p.description ?? null,
      required: required && p.default === undefined,
      default: p.default ?? null,
      options: p.enum,
    }
  }
  const asString = readString(property)
  if (Option.isSome(asString)) {
    const p = asString.value
    return {
      kind: 'string',
      key,
      label: p.title ?? labelOf(key),
      hint: p.description ?? null,
      required: required && p.default === undefined,
      default: p.default ?? null,
      minLength: p.minLength ?? null,
      maxLength: p.maxLength ?? null,
      pattern: p.pattern ?? null,
      format: p.format ?? null,
    }
  }
  const asNumber = readNumber(property)
  if (Option.isSome(asNumber)) {
    const p = asNumber.value
    return {
      kind: 'number',
      key,
      label: p.title ?? labelOf(key),
      hint: p.description ?? null,
      required: required && p.default === undefined,
      default: p.default ?? null,
      integer: p.type === 'integer',
      minimum: p.minimum ?? null,
      maximum: p.maximum ?? null,
      exclusiveMinimum: p.exclusiveMinimum ?? null,
      exclusiveMaximum: p.exclusiveMaximum ?? null,
    }
  }
  const asBoolean = readBoolean(property)
  if (Option.isSome(asBoolean)) {
    const p = asBoolean.value
    return {
      kind: 'boolean',
      key,
      label: p.title ?? labelOf(key),
      hint: p.description ?? null,
      required: false,
      default: p.default ?? null,
    }
  }
  return null
}

/**
 * A stored manifest's `settings` as form fields, or the reason it cannot be
 * drawn. `{}` is a plugin with no settings.
 * - Fields follow `propertyOrder`, the declaration order the SDK emits: the
 *   stored manifest is jsonb, whose keys come back sorted. A key the list
 *   misses (a manifest built before it) follows in stored order.
 */
export const settingsFormOf = (settings: unknown): SettingsForm => {
  if (Option.isSome(readEmpty(settings))) return { ok: true, fields: [] }
  const parsed = Option.getOrNull(readObject(settings))
  if (parsed === null)
    return {
      ok: false,
      reason:
        'settings is not an object schema — the form renders string, number, boolean and enum settings only',
    }
  const required = new Set(parsed.required ?? [])
  const properties = parsed.properties ?? {}
  const declared = (parsed.propertyOrder ?? []).filter((key) =>
    Object.hasOwn(properties, key),
  )
  const keys = [...new Set([...declared, ...Object.keys(properties)])]
  const fields: Array<SettingsField> = []
  for (const key of keys) {
    const property = properties[key]
    const field = fieldOf(key, property, required.has(key))
    if (field === null) return refusal(key, property)
    fields.push(field)
  }
  return { ok: true, fields }
}

const formValueOf = (field: SettingsField, stored: unknown): FormValue => {
  switch (field.kind) {
    case 'boolean':
      return typeof stored === 'boolean' ? stored : (field.default ?? false)
    case 'number':
      return typeof stored === 'number'
        ? String(stored)
        : field.default === null
          ? ''
          : String(field.default)
    case 'string':
      return typeof stored === 'string' ? stored : (field.default ?? '')
    case 'enum':
      return typeof stored === 'string' && field.options.includes(stored)
        ? stored
        : (field.default ?? '')
  }
}

/** The form's starting values: the row's config, else the declared default. */
export const formValuesOf = (
  fields: ReadonlyArray<SettingsField>,
  config: { readonly [key: string]: unknown },
): FormValues =>
  Object.fromEntries(
    fields.map((f) => [
      f.key,
      formValueOf(f, Object.hasOwn(config, f.key) ? config[f.key] : undefined),
    ]),
  )

/** A setting's stored value; `undefined` drops the key so the plugin's default applies. */
type Checked =
  | { readonly ok: true; readonly value: string | number | boolean | undefined }
  | { readonly ok: false; readonly error: string }

const pass = (value: string | number | boolean | undefined): Checked => ({
  ok: true,
  value,
})
const fail = (error: string): Checked => ({ ok: false, error })

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const isUri = (text: string): boolean => {
  try {
    new URL(text)
    return true
  } catch {
    return false
  }
}

const range = (field: NumberField): string | null => {
  const low = field.minimum ?? field.exclusiveMinimum
  const high = field.maximum ?? field.exclusiveMaximum
  // A bound at the safe-integer edge is an integer schema saying "any integer".
  const real = (n: number | null) =>
    n !== null && Math.abs(n) < Number.MAX_SAFE_INTEGER ? n : null
  const lo = real(low)
  const hi = real(high)
  if (lo !== null && hi !== null) return `must be between ${lo} and ${hi}`
  if (lo !== null) return `must be at least ${lo}`
  if (hi !== null) return `must be at most ${hi}`
  return null
}

const checkNumber = (field: NumberField, input: FormValue): Checked => {
  if (typeof input !== 'string') return fail('must be a number')
  const text = input.trim()
  if (text === '') return field.required ? fail('required') : pass(undefined)
  const n = Number(text)
  if (!Number.isFinite(n)) return fail('must be a number')
  if (field.integer && !Number.isInteger(n))
    return fail('must be a whole number')
  const outside =
    (field.minimum !== null && n < field.minimum) ||
    (field.maximum !== null && n > field.maximum) ||
    (field.exclusiveMinimum !== null && n <= field.exclusiveMinimum) ||
    (field.exclusiveMaximum !== null && n >= field.exclusiveMaximum)
  if (outside) return fail(range(field) ?? 'is out of range')
  return pass(n)
}

const checkString = (field: StringField, input: FormValue): Checked => {
  if (typeof input !== 'string') return fail('must be text')
  if (input === '') return field.required ? fail('required') : pass(undefined)
  if (field.minLength !== null && input.length < field.minLength)
    return fail(`must be at least ${field.minLength} characters`)
  if (field.maxLength !== null && input.length > field.maxLength)
    return fail(`must be at most ${field.maxLength} characters`)
  // Format first: a schema may emit a pattern beside it, and the format's sentence reads better.
  if (field.format === 'email' && !EMAIL.test(input))
    return fail('must be an email address')
  if (field.format === 'uri' && !isUri(input)) return fail('must be a URL')
  if (field.pattern !== null && !new RegExp(field.pattern, 'u').test(input))
    return fail(
      field.format === 'email'
        ? 'must be an email address'
        : `must match ${field.pattern}`,
    )
  return pass(input)
}

const check = (field: SettingsField, input: FormValue | undefined): Checked => {
  switch (field.kind) {
    case 'boolean':
      return typeof input === 'boolean'
        ? pass(input)
        : input === undefined
          ? pass(undefined)
          : fail('must be on or off')
    case 'number':
      return checkNumber(field, input ?? '')
    case 'string':
      return checkString(field, input ?? '')
    case 'enum': {
      const text = input ?? ''
      if (text === '')
        return field.required ? fail('required') : pass(undefined)
      return typeof text === 'string' && field.options.includes(text)
        ? pass(text)
        : fail(`must be one of ${field.options.join(', ')}`)
    }
  }
}

export type SettingsCheck =
  | {
      readonly ok: true
      /** Each field's value; `undefined` means the key comes off the config. */
      readonly values: {
        readonly [key: string]: string | number | boolean | undefined
      }
    }
  | { readonly ok: false; readonly errors: { readonly [key: string]: string } }

/** Every field checked; any error refuses the whole save. Unknown keys are ignored. */
export const checkSettings = (
  fields: ReadonlyArray<SettingsField>,
  input: FormValues,
): SettingsCheck => {
  const values: { [key: string]: string | number | boolean | undefined } = {}
  const errors: { [key: string]: string } = {}
  for (const field of fields) {
    const result = check(
      field,
      Object.hasOwn(input, field.key) ? input[field.key] : undefined,
    )
    if (result.ok) values[field.key] = result.value
    else errors[field.key] = result.error
  }
  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, values }
}

/**
 * The config to store: the row's config with each form field set or
 * dropped. Keys the form does not draw are kept — a plugin may seed config
 * the operator never edits here.
 */
export const mergeConfig = <T>(
  config: { readonly [key: string]: T },
  values: { readonly [key: string]: string | number | boolean | undefined },
): { [key: string]: T | string | number | boolean } => {
  const next: { [key: string]: T | string | number | boolean } = { ...config }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next
}
