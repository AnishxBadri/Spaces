import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { FilingKindIcon } from '#/components/filing-name'
import type { FiledUnderRow } from '#/components/files/filed-under-block'
import { recordPath } from '#/lib/record-path'
import { cn } from '#/lib/utils'
import { SheetLine } from './note-sheet'

/**
 * The rows a sheet's head holds under its title, on the page and in the
 * window alike: each a ruled 36px line with its label in the margin. The
 * sheet's closing rule follows the last one straight on.
 */
export function SheetHeadRows({ children }: { children: ReactNode }) {
  return (
    <>
      <div aria-hidden className="h-4.5" />
      {children}
    </>
  )
}

/** A head row's label in the margin, level with the row's middle. */
function MarginLabel({ children }: { children: ReactNode }) {
  return (
    <span className="flex h-9 items-center justify-end pr-1.5 text-right text-micro text-graphite">
      {children}
    </span>
  )
}

/** One head row: its label in the margin, its value on a hairline. */
export function SheetHeadRow({
  name,
  label,
  children,
  className,
}: {
  /** The row's `data-sheet-row`, what a test or a style finds it by. */
  name: string
  label: string
  children: ReactNode
  /** The value cell's own layout, past the shared height and rule. */
  className?: string | undefined
}) {
  return (
    <SheetLine margin={<MarginLabel>{label}</MarginLabel>}>
      <div
        data-sheet-row={name}
        className={cn(
          'flex min-h-9 min-w-0 items-center gap-2 border-t border-rule',
          className,
        )}
      >
        {children}
      </div>
    </SheetLine>
  )
}

/**
 * `Filed under` as chips, each a link to its page, and the `add` control
 * after them where the reader may file it further.
 */
export function SheetFilings({
  filings,
  add,
}: {
  filings: ReadonlyArray<FiledUnderRow>
  /** What follows the chips: the `+` that opens `File under…`. */
  add?: ReactNode
}) {
  return (
    <SheetHeadRow
      name="filed-under"
      label="Filed under"
      className="flex-wrap gap-1.5 py-1.5"
    >
      {filings.length === 0 && add === undefined ? (
        <span className="text-label text-graphite">Unfiled</span>
      ) : (
        filings.map((f) => (
          <FilingChip key={`${f.target.kind}-${f.target.entityId}`} f={f} />
        ))
      )}
      {add}
    </SheetHeadRow>
  )
}

/** One filing as a chip: its kind icon and its name, a link to its page. */
function FilingChip({ f }: { f: FiledUnderRow }) {
  const href = recordPath({
    kind: f.kind,
    id: f.target.entityId,
    objectSlug: f.object?.slug ?? null,
  })
  const chip =
    'flex h-5.5 max-w-full min-w-0 items-center gap-1 border border-rule bg-bone px-1.5 text-label text-foreground'
  const inner = (
    <>
      <FilingKindIcon option={f} className="shrink-0 text-graphite" />
      <span className="truncate">{f.name}</span>
    </>
  )
  return href === null ? (
    <span data-filing-chip={f.target.entityId} className={chip}>
      {inner}
    </span>
  ) : (
    <Link
      to={href}
      data-filing-chip={f.target.entityId}
      className={cn('focus-ring hover:border-hairline', chip)}
    >
      {inner}
    </Link>
  )
}
