import { Link, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef } from 'react'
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
import type { RecordTabId } from '#/lib/records/record-tabs'
import {
  canUnlink,
  holdsManyHere,
  relationNext,
  relationTabOf,
} from '#/lib/records/relation-tabs'
import type { RelationTab } from '#/lib/records/relation-tabs'
import { updateRecord } from '#/lib/server-fns'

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

/** How many rows a relationship with a tab keeps in the rail. */
const PREVIEW_ROWS = 3

/** The query key prefix every relationship tab's table reads under. */
export const RELATION_TABLE_KEY = 'relation-table'

/**
 * One relationship's writes, shared by its rail group and its tab: a
 * record joins it, or leaves it with a toast whose `Undo` joins it again.
 * - Each is the half's whole value through `updateRecord`, the one write
 *   path; a derived half's write lands on its owner. Leaving never
 *   deletes the record.
 * - `rows` are the records the half holds now, as the resolver read them;
 *   a write reads the latest, so an Undo after a reload starts from it.
 * - After a write the page reloads and every relationship table re-reads.
 */
export function useRelationEdit({
  recordId,
  slug,
  name,
  multi,
  rows,
}: {
  recordId: string
  slug: string
  /** The attribute's name, as the toast says it. */
  name: string
  multi: boolean
  rows: ReadonlyArray<{ id: string }>
}): {
  link: (id: string) => Promise<void>
  unlink: (row: { id: string; name: string }) => void
} {
  const router = useRouter()
  const queryClient = useQueryClient()
  const held = useRef<ReadonlyArray<string>>(rows.map((r) => r.id))
  useEffect(() => {
    held.current = rows.map((r) => r.id)
  }, [rows])

  async function write(id: string, action: 'link' | 'unlink') {
    await updateRecord({
      data: {
        id: recordId,
        patch: { [slug]: relationNext(held.current, id, action, multi) },
      },
    })
    held.current =
      action === 'link'
        ? [...held.current.filter((h) => h !== id), id]
        : held.current.filter((h) => h !== id)
    void router.invalidate()
    void queryClient.invalidateQueries({ queryKey: [RELATION_TABLE_KEY] })
  }

  return {
    link: (id) => write(id, 'link'),
    unlink: (row) =>
      void write(row.id, 'unlink')
        .then(() =>
          toast(`Removed ${row.name} from ${name.toLowerCase()}`, {
            action: {
              label: 'Undo',
              onClick: () =>
                void write(row.id, 'link').catch(() =>
                  toast.error('Could not undo'),
                ),
            },
          }),
        )
        .catch((err: unknown) =>
          toast.error(err instanceof Error ? err.message : 'Could not remove'),
        ),
  }
}

/**
 * `All n ›` in a relationship group's head: a link that opens its tab,
 * shown only when the group holds more than its preview.
 */
function AllLink({ tab, count }: { tab: RecordTabId; count: number }) {
  return (
    <Link
      to="."
      search={(prev) => ({ ...prev, tab })}
      resetScroll={false}
      replace
      data-rail-all
      className="focus-ring flex h-6 items-center gap-1 text-label text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground"
    >
      All <span className="tabular mono text-micro">{count}</span>
      <span aria-hidden>›</span>
    </Link>
  )
}

/**
 * A relationship group in the rail: its name with `+` at the right, each
 * row the link to the far record, ending on its lane; empty, the group's
 * one `Name +` row.
 * - `tab` is the relationship's tab: the group previews its first three
 *   rows, and past three its head reads `All n ›`, which opens the tab.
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
  tab,
}: {
  label: string
  rows: ReadonlyArray<RelationRow>
  tab?: RecordTabId | undefined
  mark?: (row: RelationRow) => ReactNode
  lane?: (row: RelationRow, index: number) => ReactNode
  add?: ((trigger: ReactElement) => ReactNode) | undefined
} & (
  | { change?: undefined; onRemove?: ((row: RelationRow) => void) | undefined }
  | { change: string; onRemove?: never }
)) {
  const shown = tab === undefined ? rows : rows.slice(0, PREVIEW_ROWS)
  return (
    <RailGroup
      label={label}
      count={rows.length}
      empty={rows.length === 0}
      add={add}
      change={change}
      all={
        tab !== undefined && rows.length > PREVIEW_ROWS ? (
          <AllLink tab={tab} count={rows.length} />
        ) : undefined
      }
    >
      {shown.map((row, i) => {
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
  pair: {
    archived: boolean
    multi?: boolean | undefined
    required?: boolean | undefined
  } | null
}

/**
 * A group for every relationship attribute a page draws no group of its
 * own for, either half, read through the resolver. A derived half whose
 * owner is archived stores nothing and is left out.
 * - The `+` and a row's unlink are `useRelationEdit`'s, the tab's writes;
 *   `setValues` puts a derived half's write on its owner.
 * - A relationship with a tab (`tabs`) previews three rows and `All n ›`.
 */
export function RelationSections({
  recordId,
  defs,
  halves,
  skip = [],
  tabs = [],
}: {
  /** The record the groups hang from, which their pickers never offer. */
  recordId: string
  defs: ReadonlyArray<PairDef>
  halves: ReadonlyArray<RelationHalfRow>
  skip?: ReadonlyArray<string>
  tabs?: ReadonlyArray<RelationTab> | undefined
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
          tab={relationTabOf(tabs, def.slug)}
        />
      ))}
    </>
  )
}

function PairSection({
  recordId,
  def,
  rows,
  tab,
}: {
  recordId: string
  def: PairDef
  rows: ReadonlyArray<RelationRow>
  tab: RecordTabId | undefined
}) {
  const multi = holdsManyHere(def)
  const edit = useRelationEdit({
    recordId,
    slug: def.slug,
    name: def.name,
    multi,
    rows,
  })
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
      tab={tab}
      add={
        multi || rows.length === 0
          ? (trigger) => (
              <PickPopover
                trigger={trigger}
                placeholder={`Add to ${def.name.toLowerCase()}…`}
                eager
                search={search}
                onPick={(hit) => edit.link(hit.id)}
              />
            )
          : undefined
      }
      onRemove={canUnlink(def) ? edit.unlink : undefined}
    />
  )
}
