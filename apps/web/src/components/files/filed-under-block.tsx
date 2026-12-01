import { Link, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronDown, icon } from '../icons'
import { FilingKindIcon, FilingName } from '../filing-name'
import { FileUnderButton } from './file-under'
import { unfileWithUndo } from './unfile'
import type { FileUnderOption } from '#/lib/documents/file-under'
import type { FileUnderSource } from '#/lib/documents/file-under-writes'
import { recordPath } from '#/lib/record-path'
import { cn } from '#/lib/utils'

/**
 * A rail's `Filed under` block, for a file and for a note: one row per
 * record or space with its own unfile, folded after five, then the dashed
 * `+ File under…`. What it reads and writes is the caller's `source`, as
 * the popover's is.
 */

/**
 * One filing as the block draws it: a popover option without the object's
 * plural, which a row never says.
 */
export type FiledUnderRow = Pick<
  FileUnderOption,
  'target' | 'name' | 'kind' | 'parents'
> & {
  readonly object: Omit<NonNullable<FileUnderOption['object']>, 'plural'> | null
}

/** Rows shown before the block folds to `n more`. */
const FOLD_AT = 5

/** The kind word at a row's end: `Company`, `Space`, a custom object's singular. */
export function filingKindWord(
  option: Pick<FiledUnderRow, 'kind' | 'object'>,
): string {
  if (option.object !== null) return option.object.singular
  switch (option.kind) {
    case 'company':
      return 'Company'
    case 'person':
      return 'Person'
    case 'deal':
      return 'Deal'
    case 'space':
      return 'Space'
    default:
      return 'Record'
  }
}

/**
 * The rows, then the block's last row: `+ File under…`, or the caller's
 * `add` in its place (an unfiled note's offer).
 */
export function FiledUnderBlock({
  filings,
  source,
  add,
}: {
  filings: ReadonlyArray<FiledUnderRow>
  source: FileUnderSource
  add?: ReactNode
}) {
  const router = useRouter()
  const [unfolded, setUnfolded] = useState(false)
  const [busy, setBusy] = useState(false)
  const shown = unfolded ? filings : filings.slice(0, FOLD_AT)
  const folded = filings.length - shown.length

  async function unfile(option: FiledUnderRow) {
    setBusy(true)
    await unfileWithUndo({
      source,
      target: option.target,
      name: option.name,
      refresh: () => router.invalidate(),
    })
    setBusy(false)
  }

  return (
    <>
      {filings.length === 0 ? null : (
        <div className="flex flex-col border border-hairline bg-paper">
          {shown.map((option) => (
            <FiledRow
              key={`${option.target.kind}-${option.target.entityId}`}
              option={option}
              busy={busy}
              onUnfile={() => void unfile(option)}
            />
          ))}
          {folded > 0 ? (
            <button
              type="button"
              onClick={() => setUnfolded(true)}
              className="focus-ring flex h-7.5 shrink-0 items-center gap-2 px-2.5 text-left text-ui text-graphite hover:bg-bone hover:text-foreground"
            >
              <span className="flex-1">{`${String(folded)} more`}</span>
              <ChevronDown aria-hidden className="size-4" />
            </button>
          ) : null}
        </div>
      )}
      {add ?? <FileUnderButton source={source} />}
    </>
  )
}

/**
 * One filing: the kind's icon in a solid cell (ink for a record, pine for a
 * space), the name, the kind word at the end. Under the pointer the row
 * turns bone and the end becomes the minus cell that unfiles it.
 */
function FiledRow({
  option,
  busy,
  onUnfile,
}: {
  option: FiledUnderRow
  busy: boolean
  onUnfile: () => void
}) {
  const isSpace = option.target.kind === 'space'
  // A custom record routes through its object's slug; a kind with no page
  // reads as plain text rather than a broken link.
  const href = recordPath({
    kind: option.kind,
    id: option.target.entityId,
    objectSlug: option.object?.slug ?? null,
  })
  return (
    <div
      data-filing={option.target.entityId}
      className="group relative flex h-row shrink-0 items-center border-b border-rule last:border-b-0 hover:bg-bone has-focus-visible:bg-bone"
    >
      <span
        className={cn(
          'flex w-9 shrink-0 items-center justify-center self-stretch',
          isSpace ? 'bg-primary' : 'bg-hairline',
        )}
      >
        <FilingKindIcon option={option} className="text-paper" />
      </span>
      <span className="flex min-w-0 flex-1 px-2.5">
        {href === null ? (
          <FilingName option={option} strong />
        ) : (
          <Link
            to={href}
            className="focus-ring flex min-w-0 flex-1 hover:underline"
          >
            <FilingName option={option} strong />
          </Link>
        )}
      </span>
      <span className="shrink-0 pr-2.5 mono text-field tracking-[0.08em] text-graphite uppercase group-hover:invisible group-has-focus-visible:invisible">
        {filingKindWord(option)}
      </span>
      <button
        type="button"
        aria-label={`Unfile from ${option.name}`}
        disabled={busy}
        onClick={onUnfile}
        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center border-l border-rule bg-bone text-foreground opacity-0 outline-none group-hover:opacity-100 hover:bg-hairline hover:text-paper focus-visible:bg-hairline focus-visible:text-paper focus-visible:opacity-100"
      >
        <icon.unfile aria-hidden className="size-4" />
      </button>
    </div>
  )
}
