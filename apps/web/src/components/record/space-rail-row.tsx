import { Link } from '@tanstack/react-router'
import type { ReactElement, ReactNode } from 'react'
import { icon, Layers } from '#/components/icons'
import { RailGroupRow } from '#/components/record/record-parts'
import { cn } from '#/lib/utils'

/**
 * One space a record is filed in, on its details column. An archived space
 * keeps the row — filings outlive an archive — dimmed, with no untag.
 * - `mark`: at the row's end, as after a filled value, the where-from
 *   square of a row the app placed.
 * - `wrapName`: the name's link handed back to the caller, to hang a
 *   popover on it.
 * - No `onRemove`: no untag, for a row that is corrected another way.
 */
export function SpaceRailRow({
  space,
  onRemove,
  mark,
  wrapName,
}: {
  space: { id: string; name: string; archived: boolean }
  onRemove?: (() => void) | undefined
  mark?: ReactNode
  wrapName?: ((link: ReactElement) => ReactNode) | undefined
}) {
  const link = (
    <Link
      to="/spaces/$spaceId"
      params={{ spaceId: space.id }}
      className={cn(
        'focus-ring min-w-0 flex-1 truncate hover:underline',
        space.archived && 'text-graphite',
      )}
    >
      {space.name}
    </Link>
  )
  return (
    <RailGroupRow className="group">
      <Layers className="size-4 shrink-0 text-graphite" />
      {wrapName === undefined ? link : wrapName(link)}
      {mark}
      {space.archived ? (
        <span className="shrink-0 mono text-micro text-graphite">archived</span>
      ) : onRemove === undefined ? null : (
        <button
          type="button"
          aria-label={`Remove from ${space.name}`}
          onClick={onRemove}
          className="focus-ring hidden size-5 items-center justify-center text-graphite group-hover:flex hover:text-foreground focus-visible:flex"
        >
          <icon.close className="size-4" />
        </button>
      )}
    </RailGroupRow>
  )
}
