import { Fragment, useState } from 'react'
import type { ReactNode } from 'react'
import type { AttributeOptions } from '@spaces/core/attributes/registry'
import { AttributeLaneName } from '#/components/attributes/rail-field'
import { EmptyRestLabel } from '#/components/attributes/value-editor'
import { isEmptyValue, setLabel } from '#/lib/records/property-fold'
import { PropertyCell } from './record-parts'
import { cn } from '#/lib/utils'

/** What the fold reads of an attribute definition. */
type FoldDef = {
  slug: string
  name: string
  type: string
  options?: AttributeOptions | null | undefined
}

/** The controlled open of the caller's create window. */
export type CreateOpener = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** The fold's quiet rows: 32px, graphite, on the rail's rules. */
const FOOT_ROW =
  'focus-ring-inset flex h-8 w-full items-center border-b border-rule bg-bone text-left text-label text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground'

/**
 * The rail's attribute rows with the empty attributes folded: the filled
 * ones in registry order, then one `n empty` row that opens in place into a
 * row per empty attribute, `Set <attribute>` where its value goes and its
 * editor on a click, then `New attribute…`, then `Fewer`.
 * - A row set while the list is open keeps its place, now filled; folded,
 *   it is a filled row in registry order and the count drops.
 * - The `n empty` row and `Fewer` are one button, so focus stays on it.
 * - `away`: attributes printed elsewhere (long text, in Overview). Never a
 *   filled row; empty, it is listed and its click goes to `onPickAway`.
 * - A status is set on the rail only where the record picks it
 *   (`settableStatus`); elsewhere an empty one is neither listed nor
 *   counted, since its row would open nothing.
 * - `create` renders the caller's create window, held open by the fold.
 * - `after`: a read-only row after the last filled row, before the fold
 *   (a record's lone readout).
 * - Nothing empty: `New attribute…` alone when `create` is given, else no
 *   row, never a `0 empty`.
 */
export function PropertyFold<TDef extends FoldDef>({
  defs,
  valueOf,
  render,
  create,
  away,
  onPickAway,
  after,
  settableStatus = false,
}: {
  defs: ReadonlyArray<TDef>
  valueOf: (def: TDef) => unknown
  render: (def: TDef) => ReactNode
  create?: ((opener: CreateOpener) => ReactNode) | undefined
  away?: ((def: TDef) => boolean) | undefined
  onPickAway?: ((def: TDef) => void) | undefined
  after?: ReactNode
  /** True where `render` gives a status its picker. */
  settableStatus?: boolean | undefined
}) {
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  // What was empty when the fold opened, so a row set meanwhile stays put.
  const [listed, setListed] = useState<ReadonlyArray<string>>([])
  const isAway = (d: TDef) => away?.(d) === true
  const isEmpty = (d: TDef) => isEmptyValue(valueOf(d))
  // An empty row the fold may offer: a Set row must open something.
  const isUnset = (d: TDef) =>
    (settableStatus || d.type !== 'status') && isEmpty(d)
  // A long text leaves the list once it has a value: Overview prints it.
  const inList = (d: TDef) =>
    open && (isUnset(d) || (!isAway(d) && listed.includes(d.slug)))
  const filled = defs.filter((d) => !isAway(d) && !isEmpty(d) && !inList(d))
  const list = defs.filter(inList)
  const emptyCount = defs.filter(isUnset).length

  const rows: Array<ReactNode> = [
    ...filled.map((d) => (
      // Keyed and typed as a listed row is, so `Fewer` moves it, not remounts.
      <EmptyRestLabel.Provider key={d.slug} value={null}>
        {render(d)}
      </EmptyRestLabel.Provider>
    )),
    <Fragment key="after">{after}</Fragment>,
    ...list.map((d) =>
      isAway(d) ? (
        <PropertyCell key={d.slug} label={<AttributeLaneName def={d} />}>
          <button
            type="button"
            onClick={() => onPickAway?.(d)}
            className="focus-ring flex h-8 w-full min-w-0 items-center rounded-md border border-transparent px-2 text-left transition-colors hover:border-rule"
          >
            <span className="min-w-0 truncate font-sans text-ui text-graphite">
              {setLabel(d.name)}
            </span>
          </button>
        </PropertyCell>
      ) : (
        <EmptyRestLabel.Provider key={d.slug} value={setLabel(d.name)}>
          {render(d)}
        </EmptyRestLabel.Provider>
      ),
    ),
  ]
  if (create && (open || emptyCount === 0))
    rows.push(
      <button
        key="create"
        type="button"
        onClick={() => setCreating(true)}
        className={FOOT_ROW}
      >
        New attribute…
      </button>,
    )
  if (open || emptyCount > 0)
    rows.push(
      // Last in the list, so opening inserts rows before it and the
      // focused button is never moved or remounted.
      <button
        key="fold"
        type="button"
        data-property-foot
        aria-expanded={open}
        onClick={() => {
          if (!open) setListed(defs.filter(isUnset).map((d) => d.slug))
          setOpen(!open)
        }}
        className={cn(
          FOOT_ROW,
          // The `n empty +` row: the + is drawn, not said, so the button's
          // name stays its count.
          !open &&
            "justify-between after:w-6 after:text-center after:text-title after:content-['+']",
        )}
      >
        {open ? 'Fewer' : `${String(emptyCount)} empty`}
      </button>,
    )

  return (
    <>
      {rows}
      {create ? create({ open: creating, onOpenChange: setCreating }) : null}
    </>
  )
}
