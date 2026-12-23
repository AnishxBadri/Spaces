import { useRouter } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { icon } from '#/components/icons'
import { BAR_HEAD_TITLE } from '#/components/page-header'
import type { MoreMenuAction } from '#/components/ui/more-menu'
import { updateRecord } from '#/lib/server-fns'
import { cn } from '#/lib/utils'

/**
 * Rename in place: the name becomes a boxed field on the head's line, its
 * text where the name's was, with `↵ save` after it.
 * ↵ or a blur saves, Escape keeps the name. Links, filings and watches point
 * at the id, so nothing else changes.
 */
export function RenameField({
  name,
  label,
  maxLength = 120,
  failure,
  onSave,
  onDone,
}: {
  name: string
  /** The field's accessible name: `Space name`. */
  label: string
  /** The longest name the server fn accepts. */
  maxLength?: number
  /** The toast when the write refuses. */
  failure: string
  /** The one write; the page reloads after it. */
  onSave: (name: string) => Promise<unknown>
  onDone: () => void
}) {
  const router = useRouter()
  const [draft, setDraft] = useState(name)
  // ↵ and the blur that follows must not save twice.
  const settled = useRef(false)

  async function save() {
    if (settled.current) return
    settled.current = true
    const next = draft.trim()
    if (!next || next === name) return onDone()
    try {
      await onSave(next)
      void router.invalidate()
    } catch {
      toast.error(failure)
    } finally {
      onDone()
    }
  }

  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <input
        autoFocus
        value={draft}
        aria-label={label}
        aria-keyshortcuts="Enter"
        maxLength={maxLength}
        // `field-sizing: content` fits it to the name where the browser has
        // it; `size` is the character count for the ones that do not.
        size={Math.max(draft.length, 1)}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void save()
          if (e.key === 'Escape') {
            settled.current = true
            onDone()
          }
        }}
        // The box's 1px edge and 6px pad hang out to the left, so the text
        // stays where the name stood.
        className={cn(
          'focus-ring-inset -ml-1.75 field-sizing-content h-7 max-w-full min-w-0 rounded-md border border-hairline bg-paper px-1.5',
          BAR_HEAD_TITLE,
        )}
      />
      <span aria-hidden className="shrink-0 mono text-micro text-graphite">
        ↵ save
      </span>
    </span>
  )
}

/** The kinds whose head renames through `updateRecord`. */
type RenamedKind = 'company' | 'person' | 'deal'

const KIND_LABEL: Record<RenamedKind, string> = {
  company: 'Company',
  person: 'Person',
  deal: 'Deal',
}

/**
 * A company's, person's or deal's name in its head, renamed through
 * `updateRecord`'s name, which writes the alias and the activity row; a
 * person's whole name splits into its two parts there.
 */
export function RecordRenameField({
  id,
  name,
  kind,
  onDone,
}: {
  id: string
  name: string
  kind: RenamedKind
  onDone: () => void
}) {
  return (
    <RenameField
      name={name}
      label={`${KIND_LABEL[kind]} name`}
      // `updateRecord` takes a name up to 200.
      maxLength={200}
      failure={`Could not rename the ${kind}`}
      onSave={(next) => updateRecord({ data: { id, name: next } })}
      onDone={onDone}
    />
  )
}

/** The head `···`'s Rename: it opens the field, so it waits for the menu. */
export function renameEntry(onSelect: () => void): MoreMenuAction {
  return {
    label: 'Rename',
    icon: <icon.edit className="size-4" />,
    onSelect,
    opens: true,
  }
}

/**
 * A person's two `···` entries: `Rename` for the whole name in place, then
 * `First and last name…`, the window that sets the two parts exactly.
 */
export function personRenameEntries(
  onRename: () => void,
  onParts: () => void,
): Array<MoreMenuAction> {
  return [
    renameEntry(onRename),
    {
      label: 'First and last name…',
      icon: <icon.edit className="size-4" />,
      opens: true,
      onSelect: onParts,
    },
  ]
}
