import { Link } from '@tanstack/react-router'
import { useMemo } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { toast } from 'sonner'
import { isDerived } from '@spaces/core/attributes/relationship'
import type { AttributeOptions } from '@spaces/core/attributes/registry'
import { icon } from '#/components/icons'
import { PickPopover } from '#/components/record/details-add'
import { RailGroup, RailGroupRow } from '#/components/record/record-parts'
import { recordPath } from '#/lib/record-path'
import { pairSectionDefs } from '#/lib/records/rail-defs'
import { pickSearch } from '#/lib/records/pick-search'

/** A record on the far side of a relationship, as the resolver names it. */
export type RelationRow = {
  id: string
  name: string
  kind: string
  objectSlug: string | null
}

/** One attribute of a relationship as the record reads it. */
export type RelationHalfRow = {
  slug: string
  derived: boolean
  items: ReadonlyArray<RelationRow>
}

/**
 * A record's values with each derived half filled from the resolver, so a
 * property row reads — and writes back — the inverse as if it were stored.
 */
export function withDerived<TValue>(
  values: Readonly<Record<string, TValue>>,
  halves: ReadonlyArray<RelationHalfRow & { value: TValue }>,
): Record<string, TValue> {
  return {
    ...values,
    ...Object.fromEntries(
      halves.filter((h) => h.derived).map((h) => [h.slug, h.value]),
    ),
  }
}

/** The rows a half holds, either side; none when the record holds none. */
export function relationRows(
  halves: ReadonlyArray<RelationHalfRow>,
  slug: string,
  derived: boolean,
): ReadonlyArray<RelationRow> {
  return (
    halves.find((h) => h.slug === slug && h.derived === derived)?.items ?? []
  )
}

/**
 * A relationship group in the rail: its name with `+` at the right, each
 * row the link to the far record, ending on its lane; empty, the group's
 * one `Name +` row.
 * - `add` wraps the `+` (or that row) in whatever adds a record — a
 *   `PickPopover`, a create window. Without it the head carries the count.
 * - `onRemove` puts an unlink at a row's end on hover and focus: the group
 *   is the relationship's only place on the page, so it must also undo it.
 * - `change` is a required single relationship (a deal's Company): `add`
 *   swaps the one record, the head reads as that, and there is no unlink,
 *   so the group never clears.
 */
export function RelationSection({
  label,
  rows,
  mark,
  lane,
  add,
  change,
  onRemove,
}: {
  label: string
  rows: ReadonlyArray<RelationRow>
  mark?: (row: RelationRow) => ReactNode
  lane?: (row: RelationRow, index: number) => ReactNode
  add?: ((trigger: ReactElement) => ReactNode) | undefined
} & (
  | { change?: undefined; onRemove?: ((row: RelationRow) => void) | undefined }
  | { change: string; onRemove?: never }
)) {
  return (
    <RailGroup
      label={label}
      count={rows.length}
      empty={rows.length === 0}
      add={add}
      change={change}
    >
      {rows.map((row, i) => {
        const href = recordPath(row)
        const body = (
          <>
            {mark ? mark(row) : null}
            <span className="min-w-0 flex-1 truncate group-hover/link:underline">
              {row.name}
            </span>
            {lane ? (
              <span className="flex max-w-30 shrink-0 items-center truncate">
                {lane(row, i)}
              </span>
            ) : null}
          </>
        )
        return (
          <RailGroupRow key={row.id}>
            {href ? (
              <Link
                to={href}
                className="group/link focus-ring flex min-w-0 flex-1 items-center gap-2.5"
              >
                {body}
              </Link>
            ) : (
              <span className="flex min-w-0 flex-1 items-center gap-2.5 text-graphite">
                {body}
              </span>
            )}
            {onRemove ? (
              <button
                type="button"
                aria-label={`Remove ${row.name}`}
                onClick={() => onRemove(row)}
                className="focus-ring hidden size-5 shrink-0 items-center justify-center text-graphite group-hover/row:flex hover:text-foreground focus-visible:flex"
              >
                <icon.close className="size-4" />
              </button>
            ) : null}
          </RailGroupRow>
        )
      })}
    </RailGroup>
  )
}

type PairDef = {
  slug: string
  name: string
  type: string
  options: AttributeOptions
  pair: { archived: boolean } | null
}

/**
 * A group for every relationship attribute a page draws no group of its
 * own for, either half, read through the resolver. A derived half whose
 * owner is archived stores nothing and is left out.
 * - The `+` writes this record's half; `setValues` puts a derived half's
 *   write on its owner.
 */
export function RelationSections({
  recordId,
  defs,
  halves,
  skip = [],
  onAdd,
}: {
  /** The record the groups hang from, which their pickers never offer. */
  recordId: string
  defs: ReadonlyArray<PairDef>
  halves: ReadonlyArray<RelationHalfRow>
  skip?: ReadonlyArray<string>
  onAdd: (slug: string, value: string | Array<string> | null) => Promise<void>
}) {
  const shown = pairSectionDefs(defs, skip)
  return (
    <>
      {shown.map((def) => (
        <PairSection
          key={def.slug}
          recordId={recordId}
          def={def}
          rows={relationRows(halves, def.slug, isDerived(def))}
          onAdd={onAdd}
        />
      ))}
    </>
  )
}

function PairSection({
  recordId,
  def,
  rows,
  onAdd,
}: {
  recordId: string
  def: PairDef
  rows: ReadonlyArray<RelationRow>
  onAdd: (slug: string, value: string | Array<string> | null) => Promise<void>
}) {
  const multi = def.options.multi === true
  const targetObjectId = def.options.targetObjectId
  const targetKind = def.options.targetKind
  const search = useMemo(
    () =>
      pickSearch(
        recordId,
        targetObjectId !== undefined
          ? { objectId: targetObjectId }
          : targetKind !== undefined
            ? { kind: targetKind }
            : null,
        rows.map((r) => r.id),
      ),
    [recordId, rows, targetKind, targetObjectId],
  )
  return (
    <RelationSection
      label={def.name}
      rows={rows}
      add={
        multi || rows.length === 0
          ? (trigger) => (
              <PickPopover
                trigger={trigger}
                placeholder={`Add to ${def.name.toLowerCase()}…`}
                eager
                search={search}
                onPick={(hit) =>
                  onAdd(
                    def.slug,
                    multi ? [...rows.map((r) => r.id), hit.id] : hit.id,
                  )
                }
              />
            )
          : undefined
      }
      onRemove={(row) =>
        void onAdd(
          def.slug,
          multi ? rows.filter((r) => r.id !== row.id).map((r) => r.id) : null,
        ).catch((err: unknown) =>
          toast.error(err instanceof Error ? err.message : 'Could not remove'),
        )
      }
    />
  )
}
