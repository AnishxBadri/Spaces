import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FilingKindIcon, FilingName } from '../filing-name'
import { ChevronDown, icon } from '../icons'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { getFilingTargets } from '#/lib/server-fns'
import type { FileUnderOption } from '#/lib/documents/file-under'
import { cn } from '#/lib/utils'

/**
 * `Any record or space`: a search over records and spaces, as the `File
 * under…` popover searches them, that narrows the list to one.
 */
export function UnderPicker({
  value,
  name,
  onChange,
}: {
  value: string | null
  name: string | null
  onChange: (under: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [bands, setBands] = useState<ReadonlyArray<{
    label: string
    options: ReadonlyArray<FileUnderOption>
  }> | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    const read = () =>
      getFilingTargets({ data: { q } }).then(
        (next) => {
          if (live) setBands(next)
        },
        () => {
          if (live) setBands([])
        },
      )
    // The first read is at once; typing waits for a pause.
    if (q.trim() === '') {
      void read()
      return () => {
        live = false
      }
    }
    const t = setTimeout(() => void read(), 150)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [open, q])

  const choose = (option: FileUnderOption | null) => {
    setPicked(option?.name ?? null)
    onChange(option?.target.entityId ?? null)
    setOpen(false)
    setQ('')
  }

  const face =
    value === null ? 'Any record or space' : (name ?? picked ?? 'A record')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-filter-picker="under"
          className="focus-ring flex h-7 w-42 shrink-0 items-center justify-between gap-1.5 rounded-md border border-hairline bg-paper pr-1.5 pl-2.5 text-left text-label text-foreground transition-colors duration-100 ease-out-quart hover:bg-bone"
        >
          <span className="min-w-0 truncate">{face}</span>
          <ChevronDown aria-hidden className="size-4 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-75 p-0"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          input.current?.focus()
        }}
      >
        <div className="flex h-9 items-center gap-2 border-b border-rule px-2.5">
          <icon.search aria-hidden className="size-4 shrink-0 text-graphite" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search records and spaces"
            aria-label="Search records and spaces"
            className="h-full min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-graphite"
          />
        </div>
        <div className="max-h-72 overflow-y-auto py-1">
          <PickerRow selected={value === null} onPick={() => choose(null)}>
            <span className="min-w-0 flex-1 truncate text-ui">
              Any record or space
            </span>
          </PickerRow>
          {(bands ?? []).map((band) => (
            <div key={band.label} role="group" aria-label={band.label}>
              <div className="flex h-7 items-center px-2.5 label-caps text-graphite">
                {band.label}
              </div>
              {band.options.map((o) => (
                <PickerRow
                  key={o.target.entityId}
                  selected={o.target.entityId === value}
                  onPick={() => choose(o)}
                >
                  <FilingKindIcon option={o} />
                  <FilingName option={o} />
                </PickerRow>
              ))}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function PickerRow({
  selected,
  onPick,
  children,
}: {
  selected: boolean
  onPick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onPick}
      className={cn(
        'focus-ring-inset flex h-7 w-full items-center gap-2 px-2.5 text-left hover:bg-bone',
        selected && 'font-medium',
      )}
    >
      {children}
    </button>
  )
}
