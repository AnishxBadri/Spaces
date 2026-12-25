import { Effect } from 'effect'
import { and, asc, desc, eq, isNotNull } from 'drizzle-orm'
import { db } from '@spaces/db'
import { importBatch, importRow } from '@spaces/db/schema'
import { importObjectOf } from '@spaces/core/writes/import/registry'
import { objectIdForKind } from '@spaces/core/writes/attributes/objects'
import {
  assignColumn,
  autoMap,
  columnStatus,
  fitMapping,
  isNewAttributeType,
  isOptionType,
  isReferenceType,
  mappableAttributes,
  optionLabelsFrom,
  pickOptionValue,
  relatedFields,
  specFor,
  summarizeSpec,
  unparsedColumns,
  validateMapping,
} from '@spaces/core/import/mapping'
import { optionValueKey, unreadOptionValues } from '@spaces/core/import/coerce'
import { summarizeReferences } from '@spaces/core/import/references'
import {
  countSpaceLabels,
  labelKey,
  pickSpaceLabel,
  summarizeSpaceColumn,
  priorSpaceLabels,
  withLabelPicks,
  withPriorLabels,
  withSpaceLabels,
} from '@spaces/core/import/spaces'
import type { SpaceLabelCount } from '@spaces/core/import/spaces'
import { createAttributeProgram } from '@spaces/core/writes/attributes/create'
import {
  lookupReferences,
  referenceColumnsOf,
  referenceLabelsOf,
} from './references'
import { liveImportSpaces } from './filings'
import { labelPicksProgram } from './label-picks'
import {
  ImportFailed,
  ImportNotFound,
  ImportRefused,
  clearPlan,
  editableBatch,
} from './stage'
import type {
  AttributeType,
  CoreIdentityKey,
  ObjectKind,
} from '@spaces/core/attributes/registry'
import type {
  ColumnSpec,
  ColumnStatus,
  ColumnTarget,
  ImportDateOrder,
  Mapping,
  MappingAttribute,
  MappingProblem,
  MappingRegistry,
  RelatedRegistry,
  Replaced,
} from '@spaces/core/import/mapping'
import type {
  ColumnSummary,
  UnreadOptionValue,
} from '@spaces/core/import/coerce'
import type { ImportFailure } from './stage'
import type { ReferenceLabel } from './references'
import type { LanguageModel } from 'ai'

/**
 * Column mapping, the wizard's second step: each source column takes one
 * target from the chosen object's registry. The rules are
 * `@spaces/core/import/mapping`'s; this module persists them on
 * `import_batch.mapping`, written on every change, so a reload resumes where
 * the operator left it.
 * Outside the server-fns barrel's modules: a plain export there ships to the
 * browser, and the tests call these programs without a request.
 */

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ImportFailed({ cause }) })

/** The sentence a caller shows for a mapping failure. */
export function mappingMessage(failure: unknown): string {
  if (failure instanceof ImportRefused) return failure.reason
  if (failure instanceof ImportNotFound) return 'This import no longer exists'
  return 'Could not save the mapping'
}

// ---------------------------------------------------------------------------
// The registry the mapping is onto
// ---------------------------------------------------------------------------

export type MappingObject = {
  id: string
  slug: string
  /** The core kind behind a system object; null for a custom one. */
  kind: ObjectKind | null
  singular: string
  plural: string
  registry: MappingRegistry
}

const readObject = (objectId: string) =>
  importObjectOf(objectId).pipe(
    Effect.mapError((e) => new ImportFailed({ cause: e.cause })),
  )

/**
 * The live object each live, written record reference points at, by the
 * reference's id: what a `related` column may fill. A derived reference
 * (a company's deals) is the other half of one written elsewhere.
 */
const relatedOf = Effect.fn('relatedOf')(function* (
  registry: MappingRegistry,
): Effect.fn.Return<Partial<Record<string, RelatedRegistry>>, ImportFailed> {
  const out: Partial<Record<string, RelatedRegistry>> = {}
  for (const attr of registry.attributes) {
    if (attr.archived || attr.type !== 'record_reference') continue
    if (attr.options.derived === true) continue
    const kind = attr.options.targetKind
    const targetId =
      attr.options.targetObjectId ??
      (kind === undefined
        ? null
        : yield* objectIdForKind(kind).pipe(
            Effect.mapError((cause) => new ImportFailed({ cause })),
          ))
    if (targetId === null) continue
    const object = yield* readObject(targetId)
    if (!object || object.archived) continue
    out[attr.id] = {
      objectId: object.id,
      kind: object.kind,
      singular: object.singular,
      plural: object.plural,
      attributes: object.registry.attributes,
      identityKeys: object.registry.identityKeys,
    }
  }
  return out
})

/**
 * The target object's attributes and identity keys, read once through
 * `importObjectOf`, the registry read the workspace export writes from,
 * with the objects its references point at. A deal with no name column is
 * named for its company.
 */
export const mappingObjectOf = Effect.fn('mappingObjectOf')(function* (
  objectId: string,
): Effect.fn.Return<MappingObject, ImportRefused | ImportFailed> {
  const object = yield* readObject(objectId)
  if (!object || object.archived)
    return yield* new ImportRefused({
      reason: 'That object is archived or no longer exists',
    })
  const company =
    object.kind === 'deal'
      ? object.registry.attributes.find(
          (a) => a.slug === 'company' && !a.archived,
        )
      : undefined
  return {
    id: object.id,
    slug: object.slug,
    kind: object.kind,
    singular: object.singular,
    plural: object.plural,
    registry: {
      ...object.registry,
      related: yield* relatedOf(object.registry),
      ...(company ? { nameFrom: company.id } : {}),
    },
  }
})

/**
 * A records batch with its object chosen — the mapping step's precondition.
 * Staged or planned: a planned batch's mapping may still change, and the
 * change discards its plan.
 */
const mappableBatch = Effect.fn('mappableBatch')(function* (batchId: string) {
  const batch = yield* editableBatch(batchId)
  // Only a batch an import plugin has yet to stage is ever empty.
  if (batch.rowCount === 0)
    return yield* new ImportRefused({
      reason: 'This file is still being read by its import plugin',
    })
  if (batch.mode !== 'records' || batch.targetObjectId === null)
    return yield* new ImportRefused({
      reason: 'Choose the object these rows go into first',
    })
  const object = yield* mappingObjectOf(batch.targetObjectId)
  return { batch, object }
})

function columnCountOf(batch: typeof importBatch.$inferSelect, width: number) {
  return batch.header?.length ?? width
}

const firstRowWidth = (batchId: string) =>
  query(() =>
    db
      .select({ cells: importRow.cells })
      .from(importRow)
      .where(eq(importRow.batchId, batchId))
      .orderBy(asc(importRow.rowNum))
      .limit(1)
      .then((rows) => rows.at(0)?.cells.length ?? 0),
  )

const allCells = (batchId: string) =>
  query(() =>
    db
      .select({ cells: importRow.cells })
      .from(importRow)
      .where(eq(importRow.batchId, batchId))
      .orderBy(asc(importRow.rowNum)),
  )

/**
 * Every committed records batch's mapping, newest first: what the labels
 * of a new `spaces` column took before.
 */
const committedMappings = () =>
  query(() =>
    db
      .select({ mapping: importBatch.mapping })
      .from(importBatch)
      .where(
        and(
          eq(importBatch.status, 'committed'),
          eq(importBatch.mode, 'records'),
          isNotNull(importBatch.mapping),
        ),
      )
      .orderBy(desc(importBatch.committedAt))
      .then((rows) => rows.flatMap((r) => (r.mapping ? [r.mapping] : []))),
  )

/**
 * Who chose a `spaces` target, so the AI may pick for its labels; without
 * one the labels are only matched by name.
 */
export type LabelAsker = {
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
}

/**
 * The mapping with its `spaces` columns' label maps filled against the live
 * spaces — every one, or only `column`'s — then each label an earlier
 * committed batch took to a live space given that space, as a pick by hand,
 * and, with an asker, the AI's confident picks laid over the labels still
 * open: one call a column. Reads the rows only when a column needs them.
 */
const fillSpaceLabels = Effect.fn('fillSpaceLabels')(function* (
  batchId: string,
  mapping: Mapping,
  column: number | null,
  asker: LabelAsker | null,
) {
  const filled = (i: number) => column === null || column === i
  const needs = mapping.some((t, i) => t.target === 'spaces' && filled(i))
  if (!needs) return mapping
  const [rows, spaces, earlier] = yield* Effect.all([
    allCells(batchId),
    liveImportSpaces(),
    committedMappings(),
  ])
  const prior = priorSpaceLabels(earlier)
  const live = new Set(spaces.map((s) => s.id))
  const fitted = withSpaceLabels(mapping, rows, spaces, column).map((t, i) =>
    filled(i) ? withPriorLabels(t, prior, live) : t,
  )
  if (asker === null) return fitted
  return yield* Effect.forEach(fitted, (t, i) => {
    if (t.target !== 'spaces' || !filled(i)) return Effect.succeed(t)
    const open = countSpaceLabels(rows.map((r) => r.cells.at(i) ?? '')).filter(
      (l) => t.labels[l.key] === null,
    )
    if (open.length === 0) return Effect.succeed(t)
    return labelPicksProgram({ labels: open, ...asker }).pipe(
      Effect.map((picks) => withLabelPicks(t, picks)),
    )
  })
})

/**
 * Every mapping write. The plan is computed from the mapping, so the write
 * that changes the mapping clears every row's plan and verdict and returns
 * the batch to `staged`, in one transaction — the preview is
 * recomputed on Continue and a stale verdict is never shown.
 */
const writeMapping = (batchId: string, mapping: Mapping) =>
  query(() =>
    db.transaction(async (tx) => {
      await tx
        .update(importBatch)
        .set({ mapping })
        .where(eq(importBatch.id, batchId))
      await clearPlan(tx, batchId)
    }),
  )

// ---------------------------------------------------------------------------
// Enter
// ---------------------------------------------------------------------------

/**
 * Continue from step 1: the first guess, from the header and the registry,
 * written to the batch. A sector-like header takes `Spaces` only when the
 * workspace has a live space. A batch already on step 2 keeps what it has.
 */
export const beginImportMappingProgram = Effect.fn('beginImportMappingProgram')(
  function* (
    batchId: string,
    asker: LabelAsker | null = null,
  ): Effect.fn.Return<Mapping, ImportFailure> {
    const { batch, object } = yield* mappableBatch(batchId)
    const width = columnCountOf(batch, yield* firstRowWidth(batchId))
    if (batch.mapping !== null) return fitMapping(batch.mapping, width)
    const headers = batch.header ?? Array.from({ length: width }, () => '')
    const hasSpaces = (yield* liveImportSpaces()).length > 0
    const guess = fitMapping(
      autoMap(headers, object.registry, { spaces: hasSpaces }),
      width,
    )
    const mapping = yield* fillSpaceLabels(batchId, guess, null, asker)
    yield* writeMapping(batchId, mapping)
    return mapping
  },
)

// ---------------------------------------------------------------------------
// One column
// ---------------------------------------------------------------------------

/** Refuse a target the object does not offer — the picker never shows one. */
function offered(
  target: ColumnTarget,
  registry: MappingRegistry,
): string | null {
  switch (target.target) {
    case 'name':
    case 'ignore':
    case 'spaces':
    case 'created':
      return null
    case 'attribute': {
      const attr = mappableAttributes(registry).find(
        (a) => a.id === target.attributeId,
      )
      if (!attr) return 'That attribute is archived or cannot hold a cell'
      if (target.dateOrder !== undefined && attr.type !== 'date')
        return 'A date order belongs to a date column'
      if (
        target.createMissing !== undefined &&
        attr.type !== 'record_reference'
      )
        return 'Create missing belongs to a record reference column'
      return null
    }
    case 'identity':
      return registry.identityKeys.some((k) => k === target.key)
        ? null
        : `${target.key} does not identify these records`
    case 'new':
      return isNewAttributeType(target.type)
        ? null
        : 'A column cannot hold that type'
    case 'ledger':
      return 'An event field belongs to a ledger import'
    case 'related': {
      const related = registry.related?.[target.via]
      if (!related)
        return 'That reference points at no record this import reaches'
      const offers = relatedFields(related).some((f) =>
        f.kind === 'identity'
          ? target.field.kind === 'identity' && target.field.key === f.key
          : target.field.kind === 'attribute' &&
            target.field.attributeId === f.attributeId,
      )
      if (!offers)
        return `That ${related.singular.toLowerCase()} field is archived or cannot hold a cell`
      const field = target.field
      const isDate =
        field.kind === 'attribute' &&
        related.attributes.some(
          (a) => a.id === field.attributeId && a.type === 'date',
        )
      if (target.dateOrder !== undefined && !isDate)
        return 'A date order belongs to a date column'
      return null
    }
  }
}

export type MapColumnResult = { mapping: Mapping; replaced: Array<Replaced> }

/**
 * A column that stays on the same attribute keeps the values picked for it:
 * the grid re-sends the target for a date order or Create missing, and the
 * value map is the server's, never read from the page.
 */
function keepValueMap(
  previous: ColumnTarget | undefined,
  next: ColumnTarget,
): ColumnTarget {
  if (
    previous?.target !== 'attribute' ||
    previous.values === undefined ||
    next.target !== 'attribute' ||
    next.attributeId !== previous.attributeId
  )
    return next
  return { ...next, values: previous.values }
}

/**
 * One column takes one target, written at once. A target another column
 * held is taken from it, and the answer names that column so the page can
 * say what the choice replaced. A `spaces` target's label map is filled
 * here, from the column's cells, whatever the caller sent.
 */
export const mapImportColumnProgram = Effect.fn('mapImportColumnProgram')(
  function* (input: {
    batchId: string
    column: number
    target: ColumnTarget
    asker?: LabelAsker
  }): Effect.fn.Return<MapColumnResult, ImportFailure> {
    const { batch, object } = yield* mappableBatch(input.batchId)
    if (batch.mapping === null)
      return yield* new ImportRefused({
        reason: 'Continue to the mapping step first',
      })
    const width = columnCountOf(batch, yield* firstRowWidth(input.batchId))
    if (input.column < 0 || input.column >= width)
      return yield* new ImportRefused({
        reason: 'That column is not in the sheet',
      })
    const refusal = offered(input.target, object.registry)
    if (refusal) return yield* new ImportRefused({ reason: refusal })
    const current = fitMapping(batch.mapping, width)
    const out = assignColumn(
      current,
      input.column,
      keepValueMap(current.at(input.column), input.target),
    )
    const mapping = yield* fillSpaceLabels(
      input.batchId,
      out.mapping,
      input.column,
      input.asker ?? null,
    )
    yield* writeMapping(input.batchId, mapping)
    return { mapping, replaced: out.replaced }
  },
)

export type PickSpaceLabelInput = {
  batchId: string
  column: number
  /** The label as the panel lists it; its key is taken here. */
  label: string
  /** Null leaves the label with no space. */
  spaceId: string | null
}

/**
 * The batch's mapping and the label's key, when `column` maps to Spaces on
 * an editable batch and holds `label`; refused otherwise. Checked before
 * anything is written for the label, a created space included.
 */
export const spaceLabelOf = Effect.fn('spaceLabelOf')(function* (
  input: Pick<PickSpaceLabelInput, 'batchId' | 'column' | 'label'>,
): Effect.fn.Return<{ mapping: Mapping; key: string }, ImportFailure> {
  const { batch } = yield* mappableBatch(input.batchId)
  const width = columnCountOf(batch, yield* firstRowWidth(input.batchId))
  const mapping = fitMapping(batch.mapping ?? [], width)
  const target = mapping.at(input.column)
  if (target?.target !== 'spaces')
    return yield* new ImportRefused({
      reason: 'That column does not map to Spaces',
    })
  const key = labelKey(input.label)
  if (!Object.hasOwn(target.labels, key))
    return yield* new ImportRefused({
      reason: `"${input.label}" is not a label in that column`,
    })
  return { mapping, key }
})

/**
 * The label panel's one write: a label of a `spaces` column takes a live
 * space, or none, and loses the AI's mark. Several labels may take one space.
 */
export const pickImportSpaceLabelProgram = Effect.fn(
  'pickImportSpaceLabelProgram',
)(function* (
  input: PickSpaceLabelInput,
): Effect.fn.Return<Mapping, ImportFailure> {
  const { mapping, key } = yield* spaceLabelOf(input)
  if (
    input.spaceId !== null &&
    !(yield* liveImportSpaces()).some((s) => s.id === input.spaceId)
  )
    return yield* new ImportRefused({
      reason: 'That space is archived or no longer exists',
    })
  const next = mapping.map((t, i) =>
    i === input.column ? pickSpaceLabel(t, key, input.spaceId) : t,
  )
  yield* writeMapping(input.batchId, next)
  return next
})

export type PickSpaceLabelsInput = {
  batchId: string
  column: number
  /** The labels as the panel lists them; their keys are taken here. */
  labels: ReadonlyArray<string>
  /** Null leaves every one with no space. */
  spaceId: string | null
}

/**
 * The label panel's pick for several labels at once: every one takes the
 * one space, or none, and loses the AI's mark, in one write. A label not in
 * the column refuses the whole pick, so nothing lands half done.
 */
export const pickImportSpaceLabelsProgram = Effect.fn(
  'pickImportSpaceLabelsProgram',
)(function* (
  input: PickSpaceLabelsInput,
): Effect.fn.Return<Mapping, ImportFailure> {
  if (input.labels.length === 0)
    return yield* new ImportRefused({ reason: 'Tick the labels to file' })
  const keys: Array<string> = []
  let mapping: Mapping | null = null
  for (const label of input.labels) {
    const out = yield* spaceLabelOf({ ...input, label })
    mapping ??= out.mapping
    keys.push(out.key)
  }
  if (mapping === null)
    return yield* new ImportRefused({ reason: 'Tick the labels to file' })
  if (
    input.spaceId !== null &&
    !(yield* liveImportSpaces()).some((s) => s.id === input.spaceId)
  )
    return yield* new ImportRefused({
      reason: 'That space is archived or no longer exists',
    })
  const spaceId = input.spaceId
  const next = mapping.map((t, i) =>
    i === input.column
      ? keys.reduce((held, key) => pickSpaceLabel(held, key, spaceId), t)
      : t,
  )
  yield* writeMapping(input.batchId, next)
  return next
})

export type PickOptionValueInput = {
  batchId: string
  column: number
  /** The value as the panel lists it; its key is taken here. */
  value: string
  /** Null leaves the value's cells empty. */
  optionId: string | null
}

/**
 * The value panel's one write: a value of a select, status or multi-select
 * column that no option spells takes one of the attribute's live options,
 * or is left empty. Several values may take one option.
 */
export const pickImportOptionValueProgram = Effect.fn(
  'pickImportOptionValueProgram',
)(function* (
  input: PickOptionValueInput,
): Effect.fn.Return<Mapping, ImportFailure> {
  const { batch, object } = yield* mappableBatch(input.batchId)
  const width = columnCountOf(batch, yield* firstRowWidth(input.batchId))
  const mapping = fitMapping(batch.mapping ?? [], width)
  const target = mapping.at(input.column)
  const attr =
    target?.target === 'attribute'
      ? object.registry.attributes.find((a) => a.id === target.attributeId)
      : undefined
  if (!attr || !isOptionType(attr.type))
    return yield* new ImportRefused({
      reason: 'That column does not map to a select or status',
    })
  const key = optionValueKey(input.value)
  const values = (yield* allCells(input.batchId)).map(
    (r) => r.cells.at(input.column) ?? '',
  )
  if (
    !unreadOptionValues(attr.type, attr.options, values).some(
      (v) => v.key === key,
    )
  )
    return yield* new ImportRefused({
      reason: `"${input.value}" is not a value in that column that needs an option`,
    })
  if (
    input.optionId !== null &&
    !(attr.options.options ?? []).some(
      (o) => o.id === input.optionId && o.archived !== true,
    )
  )
    return yield* new ImportRefused({
      reason: `That option is archived or no longer on ${attr.name}`,
    })
  const next = mapping.map((t, i) =>
    i === input.column ? pickOptionValue(t, key, input.optionId) : t,
  )
  yield* writeMapping(input.batchId, next)
  return next
})

export type CreateImportAttributeInput = {
  batchId: string
  column: number
  name: string
  type: AttributeType
  /** select / multi_select / status: the labels it is born with. */
  options: Array<string>
  dateOrder: ImportDateOrder | null
  userId: string
}

/**
 * `+ New attribute`, confirmed: the attribute is created on the target
 * object through the one create program — the same insert, slug rule and
 * option ids the attribute dialog gets — and the column maps onto it.
 */
export const createImportAttributeProgram = Effect.fn(
  'createImportAttributeProgram',
)(function* (
  input: CreateImportAttributeInput,
): Effect.fn.Return<MapColumnResult & { attributeId: string }, ImportFailure> {
  const { batch, object } = yield* mappableBatch(input.batchId)
  if (batch.mapping === null)
    return yield* new ImportRefused({
      reason: 'Continue to the mapping step first',
    })
  const width = columnCountOf(batch, yield* firstRowWidth(input.batchId))
  if (input.column < 0 || input.column >= width)
    return yield* new ImportRefused({
      reason: 'That column is not in the sheet',
    })
  if (!isNewAttributeType(input.type))
    return yield* new ImportRefused({
      reason: 'A column cannot hold that type',
    })
  const created = yield* createAttributeProgram({
    objectId: object.id,
    name: input.name,
    type: input.type,
    options: input.options.map((label) => ({ label })),
    createdBy: input.userId,
  }).pipe(
    Effect.catchTags({
      AttributeCreateRejected: (e) => new ImportRefused({ reason: e.message }),
      AttributeQueryFailed: (e) => new ImportFailed({ cause: e.cause }),
      ObjectQueryFailed: (e) => new ImportFailed({ cause: e.cause }),
      SystemObjectNotSeeded: (e) => new ImportFailed({ cause: e }),
    }),
  )
  const target: ColumnTarget =
    input.type === 'date' && input.dateOrder !== null
      ? {
          target: 'attribute',
          attributeId: created.id,
          dateOrder: input.dateOrder,
        }
      : { target: 'attribute', attributeId: created.id }
  const out = assignColumn(
    fitMapping(batch.mapping, width),
    input.column,
    target,
  )
  yield* writeMapping(input.batchId, out.mapping)
  return { ...out, attributeId: created.id }
})

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export type ColumnRead = {
  values: Array<string>
  spec: ColumnSpec | null
  /** Null for an ignored column — and for a reference, which is looked up, not read. */
  summary: ColumnSummary | null
  /** A reference column: its count is `n of m found`. */
  reference: boolean
}

/** Each mapped column read over every staged row. */
export function readColumns(
  mapping: Mapping,
  registry: MappingRegistry,
  rows: ReadonlyArray<{ cells: Array<string> }>,
): Array<ColumnRead> {
  return mapping.map((target, i) => {
    const values = rows.map((r) => r.cells.at(i) ?? '')
    const spec = specFor(target, registry)
    const reference = spec !== null && isReferenceType(spec.type)
    return {
      values,
      spec,
      summary: spec && !reference ? summarizeSpec(spec, values) : null,
      reference,
    }
  })
}

/**
 * What stops the mapping step advancing: the mapping's own rules, then the
 * columns where nothing parses. The step's view and the preview's refusal
 * read the one list.
 */
export function mappingProblemsOf(
  mapping: Mapping,
  registry: MappingRegistry,
  header: ReadonlyArray<string> | null,
  columns: ReadonlyArray<ColumnRead>,
): Array<MappingProblem> {
  return [
    ...validateMapping(mapping, registry, header),
    ...unparsedColumns(
      mapping,
      columns.map((c) => c.summary),
      header,
    ),
  ]
}

/** Failures a head's click shows per column; the count is always whole. */
export const FAILURES_SHOWN = 100

export type ColumnView = {
  /**
   * Non-blank cells that read — or, on a reference column, that found their
   * record — of `total`. Null when the column is ignored.
   */
  parsed: number | null
  /** `found` on a reference column, whose head reads `n of m found`. */
  unit: 'parse' | 'found'
  total: number
  blanks: number
  status: ColumnStatus | null
  failureCount: number
  /** The first `FAILURES_SHOWN` refusals, by 1-based row number. */
  failures: Array<{ rowNum: number; raw: string; reason: string }>
  /** What a `+ New attribute` select / multi-select is offered as options. */
  labels: { select: Array<string>; multi: Array<string> }
  /** A `spaces` column's label panel; null on any other column. */
  spaceLabels: Array<SpaceLabelView> | null
  /**
   * An option column's value panel: the values no option spells and the
   * options they may take. Null unless the column holds such a value.
   */
  optionValues: OptionValuesView | null
}

/** One value in the value panel: its count and what was picked for it. */
export type OptionValueView = UnreadOptionValue & {
  /** The option picked, or null for one left empty; meaningless unpicked. */
  optionId: string | null
  picked: boolean
}

export type OptionValuesView = {
  values: Array<OptionValueView>
  /** The attribute's live options, in its order. */
  options: Array<{ id: string; label: string }>
}

/** An attribute column's value panel, when its values need one. */
function optionValuesOf(
  target: ColumnTarget,
  spec: ColumnSpec | null,
  values: ReadonlyArray<string>,
): OptionValuesView | null {
  if (target.target !== 'attribute' || !spec || !isOptionType(spec.type))
    return null
  const unread = unreadOptionValues(spec.type, spec.options, values)
  if (unread.length === 0) return null
  const map = target.values ?? {}
  return {
    values: unread.map((v) => {
      const picked = Object.hasOwn(map, v.key)
      return { ...v, picked, optionId: picked ? (map[v.key] ?? null) : null }
    }),
    options: (spec.options.options ?? [])
      .filter((o) => o.archived !== true)
      .map((o) => ({ id: o.id, label: o.label })),
  }
}

/** One label in the panel: its count, its space, and the AI's mark. */
export type SpaceLabelView = SpaceLabelCount & {
  spaceId: string | null
  /** The model's confidence while the pick is still the AI's; else null. */
  proposed: number | null
}

/** A live space the panel's picker offers, by its path. */
export type SpaceOption = { id: string; path: string }

/** Each live space by its ` › ` path, in path order. */
function spaceOptionsOf(
  spaces: ReadonlyArray<{ id: string; name: string; parentId: string | null }>,
): Array<SpaceOption> {
  const byId = new Map(spaces.map((s) => [s.id, s]))
  const pathOf = (id: string): string => {
    const names: Array<string> = []
    const seen = new Set<string>()
    let at = byId.get(id)
    while (at && !seen.has(at.id)) {
      seen.add(at.id)
      names.unshift(at.name)
      at = at.parentId === null ? undefined : byId.get(at.parentId)
    }
    return names.join(' › ')
  }
  return spaces
    .map((s) => ({ id: s.id, path: pathOf(s.id) }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id))
}

export type ImportMappingView = {
  object: {
    id: string
    singular: string
    plural: string
    identityKeys: Array<CoreIdentityKey>
  }
  /** The attributes the picker offers, in registry order. */
  attributes: Array<MappingAttribute>
  /** Reference attribute id → what it points at (`record → Companies`, `member`). */
  references: Partial<Record<string, ReferenceLabel>>
  /** Reference attribute id → the object a `related` column fills. */
  related: Partial<Record<string, RelatedRegistry>>
  /** The reference a nameless row is named for; null when none. */
  nameFrom: string | null
  mapping: Mapping
  columns: Array<ColumnView>
  /** What stops the step advancing — empty when it may. */
  problems: Array<MappingProblem>
  /** The live spaces a label may take; empty unless a column maps to Spaces. */
  spaces: Array<SpaceOption>
}

/**
 * Step 2's data: the mapping, the registry it is onto, and each column read
 * over every staged row — the parse count its head shows, the refusals
 * behind it, and the distinct values a new select would be born with.
 * Null while the batch is still on step 1.
 */
export const loadImportMappingProgram = Effect.fn('loadImportMappingProgram')(
  function* (
    batchId: string,
  ): Effect.fn.Return<ImportMappingView | null, ImportFailure> {
    const batch = yield* query(() =>
      db
        .select()
        .from(importBatch)
        .where(eq(importBatch.id, batchId))
        .then((rows) => rows.at(0)),
    )
    if (!batch) return yield* new ImportNotFound()
    if (
      batch.mapping === null ||
      batch.mode !== 'records' ||
      batch.targetObjectId === null
    )
      return null
    const object = yield* mappingObjectOf(batch.targetObjectId)
    const rows = yield* query(() =>
      db
        .select({ rowNum: importRow.rowNum, cells: importRow.cells })
        .from(importRow)
        .where(eq(importRow.batchId, batchId))
        .orderBy(asc(importRow.rowNum)),
    )
    const width = columnCountOf(batch, rows.at(0)?.cells.length ?? 0)
    const mapping = fitMapping(batch.mapping, width)
    const registry = object.registry
    const summaries = readColumns(mapping, registry, rows)
    // The same lookup the preview makes, read-only, so a miss shows here.
    const refColumns = yield* referenceColumnsOf(mapping, registry)
    const lookup = yield* lookupReferences(refColumns, rows)
    const toRow = (row: number) => rows[row].rowNum
    const columns = summaries.map(
      ({ values, spec, summary }, i): ColumnView => {
        const blanks = values.filter((v) => v.trim() === '').length
        const labels = {
          select: optionLabelsFrom('select', values),
          multi: optionLabelsFrom('multi_select', values),
        }
        const target = mapping[i]
        if (target.target === 'spaces') {
          const found = summarizeSpaceColumn(values, target.labels)
          const proposed = target.proposed ?? {}
          return {
            spaceLabels: countSpaceLabels(values).map((l) => ({
              ...l,
              spaceId: target.labels[l.key] ?? null,
              proposed: proposed[l.key] ?? null,
            })),
            parsed: found.found,
            unit: 'found',
            total: found.total,
            blanks,
            status: found.failures.length > 0 ? 'warn' : 'ok',
            failureCount: found.failures.length,
            failures: found.failures.slice(0, FAILURES_SHOWN).map((f) => ({
              rowNum: toRow(f.row),
              raw: f.raw,
              reason: f.reason,
            })),
            labels,
            optionValues: null,
          }
        }
        const refColumn = refColumns.get(i)
        if (refColumn) {
          const found = summarizeReferences(
            refColumn,
            values,
            lookup.get(i) ?? new Map(),
          )
          return {
            parsed: found.found,
            unit: 'found',
            total: found.total,
            blanks,
            status: found.failures.length > 0 ? 'warn' : 'ok',
            failureCount: found.failures.length,
            failures: found.failures.slice(0, FAILURES_SHOWN).map((f) => ({
              rowNum: toRow(f.row),
              raw: f.raw,
              reason: f.reason,
            })),
            labels,
            spaceLabels: null,
            optionValues: null,
          }
        }
        if (!spec || !summary)
          return {
            parsed: null,
            unit: 'parse',
            total: values.length - blanks,
            blanks,
            status: null,
            failureCount: 0,
            failures: [],
            labels,
            spaceLabels: null,
            optionValues: null,
          }
        return {
          parsed: summary.parsed,
          unit: 'parse',
          total: summary.total,
          blanks,
          status: columnStatus(mapping[i], spec, summary, blanks),
          failureCount: summary.failures.length,
          failures: summary.failures.slice(0, FAILURES_SHOWN).map((f) => ({
            rowNum: toRow(f.row),
            raw: f.raw,
            reason: f.reason,
          })),
          labels,
          spaceLabels: null,
          optionValues: optionValuesOf(target, spec, values),
        }
      },
    )
    const spaces = mapping.some((t) => t.target === 'spaces')
      ? spaceOptionsOf(yield* liveImportSpaces())
      : []
    return {
      object: {
        id: object.id,
        singular: object.singular,
        plural: object.plural,
        identityKeys: [...registry.identityKeys],
      },
      attributes: mappableAttributes(registry),
      references: yield* referenceLabelsOf(registry),
      related: registry.related ?? {},
      nameFrom: registry.nameFrom ?? null,
      mapping,
      columns,
      problems: mappingProblemsOf(mapping, registry, batch.header, summaries),
      spaces,
    }
  },
)
