import { icon } from '#/components/icons'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { AiCell } from './ai-cell'
import { AttributeDialog } from './attribute-dialog'
import type { EditableAttribute } from './attribute-dialog'
import { MONO_VALUE_TYPES, ValueEditor } from './value-editor'
import type { RefNames, RegistryEntry, StatusEdit } from './value-editor'
import { attributeIcon } from './type-icon'
import {
  PropertyCell,
  REJECT_HOLD_MS,
  REJECT_LEAVE_MS,
} from '#/components/record/record-parts'
import type { RejectPhase } from '#/components/record/record-parts'
import { WhereFromMark } from '#/components/record/where-from'
import type { WhereFrom } from '#/lib/server-fns'

/**
 * One labelled attribute in a record's property grid. A rejected write (a
 * required attribute cleared, an invalid value) is shown inline under the
 * field and the editor remounts to the stored value — not a toast-and-revert
 * the reader has to reconcile across the screen. The server's message is
 * `slug: detail`; the slug is redundant next to the label, so it's cut.
 *
 * The visual half of that path: the snap back to the stored value is what the remount already does, and the
 * cell reads crimson in place for two seconds on top of it. It runs off the
 * rejection `setValues` already returns — the same rejected promise the error
 * line reads — so nothing asks the server a second time.
 */
export function RailField({
  def,
  value,
  refNames,
  onSave,
  attr,
  objectLabel,
  objectPlural,
  onAttributeSaved,
  entityId,
  fillFrom,
  whereFrom,
  statusEdit,
}: {
  def: RegistryEntry
  value: unknown
  refNames?: RefNames | undefined
  onSave: (value: unknown) => Promise<void>
  /** the attribute row, when the rail may open the edit dialog */
  attr?: EditableAttribute | undefined
  objectLabel?: string | undefined
  /** The object's plural, for the edit window's head (`on Companies`). */
  objectPlural: string
  onAttributeSaved?: (() => void) | undefined
  /**
   * The record the field belongs to: given, an AI attribute grows
   * its cell trigger beside the value, inside an `AiCellsProvider`.
   */
  entityId?: string | undefined
  /** The record kind whose vocabulary the edit window's Fill from offers. */
  fillFrom?: 'company' | 'person' | undefined
  /** Where the value came from, when a source filled it. */
  whereFrom?: WhereFrom | undefined
  /** How a status changes on this record's rail. */
  statusEdit?: StatusEdit | undefined
}) {
  const [editing, setEditing] = useState(false)
  const { error, attempt, reject, save } = useRejectedWrite(def.slug, onSave)

  return (
    <PropertyCell
      className="group/rail"
      wide={MONO_VALUE_TYPES.has(def.type)}
      reject={reject}
      label={
        <>
          <AttributeLaneName def={def} />
          {attr ? (
            <button
              type="button"
              aria-label={`Edit attribute ${def.name}`}
              title="Edit attribute"
              onClick={() => setEditing(true)}
              className="focus-ring flex size-4 shrink-0 items-center justify-center text-graphite opacity-0 transition-opacity duration-150 group-hover/rail:opacity-100 hover:text-foreground focus-visible:opacity-100"
            >
              <icon.edit className="size-4" />
            </button>
          ) : null}
        </>
      }
      below={
        error ? (
          <p role="alert" className="pt-1 text-label text-destructive">
            {error}
          </p>
        ) : null
      }
    >
      {attr ? (
        <AttributeDialog
          mode="edit"
          attr={attr}
          objectLabel={objectLabel}
          objectPlural={objectPlural}
          fillFrom={fillFrom}
          open={editing}
          onOpenChange={setEditing}
          onSaved={() => onAttributeSaved?.()}
        />
      ) : null}
      <MaybeAiCell def={def} entityId={entityId}>
        <WithWhereFrom label={def.name} from={whereFrom}>
          <ValueEditor
            key={attempt}
            def={def}
            value={value}
            variant="field"
            refNames={refNames}
            statusEdit={statusEdit}
            onSave={(v) => void save(v)}
          />
        </WithWhereFrom>
      </MaybeAiCell>
    </PropertyCell>
  )
}

/**
 * An attribute's name on the rail's label lane: its type's glyph, then the
 * name on one line, cut with the whole name (and description) in its title.
 */
export function AttributeLaneName({
  def,
}: {
  def: Pick<RegistryEntry, 'name' | 'type'> & {
    options?: RegistryEntry['options'] | undefined
    description?: string | null | undefined
  }
}) {
  const TypeIcon = attributeIcon(def)
  return (
    <>
      <TypeIcon aria-hidden className="mr-1 size-4 shrink-0" />
      <span
        className="min-w-0 truncate"
        title={def.description ? `${def.name}: ${def.description}` : def.name}
      >
        {def.name}
      </span>
    </>
  )
}

/** The value, then its where-from square when a source filled it. */
function WithWhereFrom({
  label,
  from,
  children,
}: {
  label: string
  from: WhereFrom | undefined
  children: ReactNode
}) {
  if (from === undefined) return children
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      <WhereFromMark label={label} from={from} />
    </div>
  )
}

/** The AI cell wrapper when the rail knows its record; the bare editor otherwise. */
function MaybeAiCell({
  def,
  entityId,
  children,
}: {
  def: RegistryEntry
  entityId: string | undefined
  children: ReactNode
}) {
  return entityId === undefined ? (
    children
  ) : (
    <AiCell def={def} entityId={entityId}>
      {children}
    </AiCell>
  )
}

/**
 * A value write that can be refused: the server's message without its
 * `slug: ` prefix, an `attempt` to remount the editor on (the snap back to
 * the stored value), and the crimson `reject` phase for two seconds. It runs
 * off the rejection the write already returns, so nothing asks twice.
 */
export function useRejectedWrite(
  slug: string,
  onSave: (value: unknown) => Promise<void>,
) {
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [reject, setReject] = useState<RejectPhase>('rest')

  // The clock behind the two-second hold. `attempt` is in the deps so a
  // second rejection during a hold restarts it rather than being swallowed
  // by a phase that did not change.
  useEffect(() => {
    if (reject === 'rest') return
    const leaving = reject === 'leaving'
    const t = setTimeout(
      () => setReject(leaving ? 'rest' : 'leaving'),
      leaving ? REJECT_LEAVE_MS : REJECT_HOLD_MS - REJECT_LEAVE_MS,
    )
    return () => clearTimeout(t)
  }, [reject, attempt])

  /** Resolves whether the write landed; it never rejects. */
  function save(value: unknown): Promise<boolean> {
    return onSave(value).then(
      () => {
        setError(null)
        setReject('rest')
        return true
      },
      (err: unknown) => {
        const raw = err instanceof Error ? err.message : 'Could not save'
        setError(raw.replace(new RegExp(`^${slug}: `), ''))
        setAttempt((n) => n + 1)
        setReject('hold')
        return false
      },
    )
  }

  return { error, attempt, reject, save }
}
