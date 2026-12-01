import { KindIcon } from './kind-icon'
import type { FileUnderOption } from '#/lib/documents/file-under'
import { cn } from '#/lib/utils'

/**
 * A record or a space something is filed under, as every filing surface
 * draws it: its kind icon, and its name after its parents. A file's rail
 * and popover and the lists' `Filed under` picker share them.
 */

/** A record's or a space's kind icon, as the rail and the popover lead with it. */
export function FilingKindIcon({
  option,
  className,
}: {
  option: {
    readonly kind: string
    readonly object: Pick<
      NonNullable<FileUnderOption['object']>,
      'singular' | 'icon'
    > | null
  }
  className?: string | undefined
}) {
  return (
    <KindIcon
      of={{
        kind: option.kind,
        objectLabel: option.object?.singular ?? null,
        objectIcon: option.object?.icon ?? null,
      }}
      {...(className === undefined ? {} : { className })}
    />
  )
}

/** `Proptech › Property ops`: a space's parents in graphite, then its name. */
export function FilingName({
  option,
  strong = false,
}: {
  option: Pick<FileUnderOption, 'name' | 'parents'>
  /** The rail sets the name in medium; the popover in regular. */
  strong?: boolean
}) {
  return (
    <span className="min-w-0 flex-1 truncate text-ui">
      {option.parents.length === 0 ? null : (
        <span className="text-graphite">{`${option.parents.join(' › ')} › `}</span>
      )}
      <span className={cn(strong && 'font-medium')}>{option.name}</span>
    </span>
  )
}
