import { useMemo, useState } from 'react'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import { Select } from '#/components/ui/select'
import type { SelectItem } from '#/components/ui/select'
import type { SpaceLabelView, SpaceOption } from '#/lib/import/mapping'

/**
 * The label panel under the mapping grid, one per column mapped to Spaces:
 * every distinct label with its row count, most rows first, and for each the
 * space picker by path, `Create space…`, or no space. A pick the AI made and
 * nobody has changed reads `AI · 92%` beside it; any change drops the mark.
 * The list scrolls inside the panel, so three hundred labels never push the
 * page.
 */

/** The picker's own rows: no space, and `Create space…`. */
const NONE = 'none'
const CREATE = 'create'

/** `AI · 92%`: how an AI pick is marked while it stands. */
export function aiPickMark(confidence: number): string {
  return `AI · ${String(Math.round(confidence * 100))}%`
}

export function SpaceLabelsPanel({
  columnName,
  labels,
  spaces,
  disabled,
  onPick,
  onCreate,
}: {
  columnName: string
  labels: ReadonlyArray<SpaceLabelView>
  spaces: ReadonlyArray<SpaceOption>
  disabled: boolean
  onPick: (label: string, spaceId: string | null) => void
  /** Resolves once the space exists and is picked. */
  onCreate: (label: string, name: string) => Promise<void>
}) {
  const items = useMemo(
    (): Array<SelectItem<string>> => [
      { value: CREATE, label: 'Create space…' },
      { value: NONE, label: 'No space' },
      ...spaces.map((s) => ({ value: s.id, label: s.path })),
    ],
    [spaces],
  )
  const mapped = labels.filter((l) => l.spaceId !== null).length
  return (
    <section
      data-space-labels
      aria-label={`Labels in ${columnName}`}
      className="flex shrink-0 flex-col border border-rule"
    >
      <div className="flex h-10 shrink-0 items-center gap-3 border-b border-rule bg-bone px-4">
        <span className="label-caps text-foreground">Spaces</span>
        <span className="min-w-0 flex-1 truncate text-ui">
          {columnName}: each label files its rows in the space it takes
        </span>
        <span className="tabular shrink-0 mono text-micro text-graphite">
          {mapped.toLocaleString('en-US')} of{' '}
          {labels.length.toLocaleString('en-US')} mapped
        </span>
      </div>
      <ul data-space-labels-list className="max-h-96 overflow-y-auto">
        {labels.map((l) => (
          <LabelRow
            key={l.key}
            label={l}
            items={items}
            disabled={disabled}
            onPick={onPick}
            onCreate={onCreate}
          />
        ))}
      </ul>
    </section>
  )
}

function LabelRow({
  label,
  items,
  disabled,
  onPick,
  onCreate,
}: {
  label: SpaceLabelView
  items: ReadonlyArray<SelectItem<string>>
  disabled: boolean
  onPick: (label: string, spaceId: string | null) => void
  onCreate: (label: string, name: string) => Promise<void>
}) {
  const [naming, setNaming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function create() {
    if (naming === null || naming.trim() === '' || busy) return
    setBusy(true)
    try {
      await onCreate(label.label, naming.trim())
      setNaming(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li
      data-space-label={label.key}
      className="flex h-10 items-center gap-3 border-b border-rule px-4 last:border-b-0"
    >
      <span className="min-w-0 flex-1 truncate text-ui" title={label.label}>
        {label.label}
      </span>
      <span className="tabular w-20 shrink-0 text-right mono text-micro text-graphite">
        {label.rows.toLocaleString('en-US')} {label.rows === 1 ? 'row' : 'rows'}
      </span>
      {naming === null ? (
        <Select
          aria-label={`Space for ${label.label}`}
          width="content"
          inset
          className="w-72 shrink-0"
          value={label.spaceId ?? NONE}
          items={items}
          searchPlaceholder="Search spaces…"
          disabled={disabled}
          onChange={(v) => {
            if (v === CREATE) setNaming(label.label)
            else onPick(label.label, v === NONE ? null : v)
          }}
        />
      ) : (
        <form
          className="flex w-72 shrink-0 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <Input
            aria-label={`Name the space for ${label.label}`}
            autoFocus
            className="h-[1.625rem] min-w-0 flex-1"
            value={naming}
            onChange={(e) => setNaming(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setNaming(null)
            }}
          />
          <Button
            type="submit"
            size="sm"
            pending={busy}
            disabled={naming.trim() === ''}
          >
            Create
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setNaming(null)}
          >
            Cancel
          </Button>
        </form>
      )}
      <span
        data-ai-pick={label.proposed === null ? undefined : ''}
        title={
          label.proposed === null
            ? undefined
            : 'Picked by AI; change it and the pick is yours'
        }
        className="w-16 shrink-0 mono text-micro whitespace-nowrap text-graphite"
      >
        {label.proposed === null ? null : aiPickMark(label.proposed)}
      </span>
    </li>
  )
}
