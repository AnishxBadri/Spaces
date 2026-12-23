import { ChevronDown, icon } from '#/components/icons'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { toast } from 'sonner'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  MenuCheck,
} from '#/components/ui/dropdown-menu'
import { Input } from '#/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '#/components/ui/popover'
import { useCallingCodes } from './calling-codes'
import { attributeIcon } from './type-icon'
import { DitherMark, InitialsMark } from '#/components/record/record-parts'
import { Badge } from '#/components/ui/badge'
import { Checkbox } from '#/components/ui/checkbox'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '#/components/ui/tooltip'
import { liveOptions, optionState } from '@spaces/core/attributes/options'
import { isNonIdentityValue } from '@spaces/core/attributes/registry'
import {
  phoneProblem,
  formatPhone,
  toE164,
} from '@spaces/core/attributes/phone'
import { formatDay, formatNumber } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { fmtMoney } from '@spaces/core/portfolio/format'
import { listUsers, searchEntities } from '#/lib/server-fns'
import { cn } from '#/lib/utils'
import type { AttributeOptions } from '@spaces/core/attributes/registry'

/**
 * Typed attribute editors — ONE implementation shared by table cells,
 * record rails, and create modals. `variant` only changes chrome:
 * - 'cell': inset in a table cell, no rule.
 * - 'field': a record's property row — reads as a value, the rule on hover.
 * - 'form': inside a form beside `Input`s — the rule at rest, flush left.
 */

type Variant = 'cell' | 'field' | 'form'

/** The picker/input box for the two non-cell variants. */
const boxChrome = (variant: Variant) =>
  variant === 'form'
    ? 'focus-ring h-8 rounded-md border border-rule bg-paper px-2.5 transition-colors'
    : 'focus-ring h-8 rounded-md border border-transparent px-2 transition-colors hover:border-rule'

/**
 * A picker trigger off the table: the box, but growing past 32px when its
 * chips wrap — a property row or a form shows every value, where a table
 * cell clips to its one line.
 */
const pickerChrome = (variant: Variant) =>
  cn(
    boxChrome(variant),
    'h-auto min-h-8 w-full py-1 data-[state=open]:border-rule',
  )

/**
 * What an empty value prints at rest in place of the dash: the rail fold's
 * `Set <attribute>` while it lists the empty attributes. `null` is the dash.
 */
export const EmptyRestLabel = createContext<string | null>(null)

/**
 * An empty value: one em dash in sans graphite whatever face the value would
 * print in, because in mono an em dash reads as a hyphen.
 */
function EmptyDash() {
  const label = useContext(EmptyRestLabel)
  return (
    <span
      data-empty-dash
      className={cn(
        'font-sans text-ui text-graphite',
        label !== null && 'min-w-0 truncate',
      )}
    >
      {label ?? '—'}
    </span>
  )
}

/** The dash sits on the input's text inset: its padding plus the 1px border the overlay has not. */
const DASH_INSET: Record<Variant, string> = {
  cell: 'px-1',
  field: 'px-2.25',
  form: 'px-2.75',
}

/**
 * The types whose value prints in mono: in a property row each may drop
 * under its label when it does not fit beside it (`PropertyCell`'s `wide`).
 */
export const MONO_VALUE_TYPES: ReadonlySet<string> = new Set([
  'domain',
  'email',
  'phone',
  'url',
])

/** A url at rest: host and path, without the scheme, `www.` or a closing `/`. */
export function urlAtRest(raw: string): string {
  return raw
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '')
}

/** Only a web address opens in a new tab; anything else stays text. */
function webHref(raw: string): string | null {
  return /^https?:\/\//i.test(raw.trim()) ? raw.trim() : null
}

/**
 * A mono value cut in the middle when even its own line is too narrow: the
 * head ellipsizes, the tail stays, so a domain keeps its suffix. The whole
 * value is the `title`.
 */
export function MiddleCut({
  text,
  className,
}: {
  text: string
  className?: string | undefined
}) {
  const tail = Math.min(9, Math.floor(text.length / 2))
  const cut = text.length - tail
  return (
    <span title={text} className={cn('flex min-w-0', className)}>
      <span className="truncate">{text.slice(0, cut)}</span>
      <span className="shrink-0 whitespace-pre">{text.slice(cut)}</span>
    </span>
  )
}

export type RegistryEntry = {
  id?: string
  slug: string
  name: string
  type: string
  options: AttributeOptions | null
  isSystem: boolean
  description?: string | null
}

/**
 * How a status changes where its editor sits.
 * - `move` (the default): a deal's stage, moved only by Move stage on the
 *   record, which logs a reason. Here it reads, its tooltip naming `M`.
 * - `pick`: set from its options as a select is, through the record's one
 *   attribute write.
 * - `read`: reads only, naming no verb the record lacks.
 */
export type StatusEdit = 'move' | 'pick' | 'read'

/** id → display name for reference/actor values, supplied by the caller. */
export type RefNames = Record<string, { name: string } | string>

export function refName(refNames: RefNames | undefined, id: string): string {
  const hit = refNames?.[id]
  if (!hit) return '…'
  return typeof hit === 'string' ? hit : hit.name
}

type Props = {
  def: RegistryEntry
  value: unknown
  onSave: (value: unknown) => void
  variant: Variant
  /** display names for record/actor reference ids */
  refNames?: RefNames | undefined
  /**
   * False where the value is not a record's, as in a filter condition: there
   * is nothing to copy or open, so a url, email, domain or phone has neither.
   */
  stored?: boolean | undefined
  /** How a status changes here; `move` when left out. */
  statusEdit?: StatusEdit | undefined
}

/**
 * Create-dialog layout is type-driven, never hand-placed — the registry
 * generates the form, so the span rule must survive any custom attribute.
 * Half-width is the default; only genuinely long-form fields span both
 * columns. Description is the one long-form field, by convention.
 */
export function fieldSpanClass(def: { type: string; slug: string }): string {
  return def.slug === 'description' ? 'sm:col-span-2' : ''
}

export function optionLabel(def: RegistryEntry, id: unknown): string {
  return optionState(def, id).label
}

export { liveOptions, optionState }

/**
 * The one chip for a select/status/multi_select value. Archived options
 * lose their hue and gain a tooltip rather than disappearing — the
 * deliberate deviation from Attio.
 */
export function OptionChip({
  def,
  id,
  className,
  title,
}: {
  def: RegistryEntry
  id: unknown
  className?: string
  /** The label whole, where the chip may be cut to its row. */
  title?: string | undefined
}) {
  const state = optionState(def, id)
  return (
    // The one badge that sizes to its text instead of to the 20px lane: it
    // renders inside table cells and property rows that set their own height,
    // so `h-auto py-0.5` keeps the chip intrinsic and `inline-flex` keeps it
    // inline-level where the parent is not a flex row.
    <Badge
      option={state.option}
      index={state.index}
      archived={state.archived}
      title={state.archived ? 'Archived option' : title}
      className={cn('inline-flex h-auto truncate py-0.5', className)}
    >
      {state.label}
    </Badge>
  )
}

export function ValueEditor({
  def,
  value,
  onSave,
  variant,
  refNames,
  stored,
  statusEdit = 'move',
}: Props) {
  switch (def.type) {
    case 'record_reference':
      return (
        <RecordRefPicker
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          refNames={refNames}
        />
      )
    case 'actor_reference':
      return (
        <ActorPicker
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          refNames={refNames}
        />
      )
    case 'status':
      // A form sets the stage a record is born at — no move, so no reason.
      // A record with no Move stage picks its status as a select.
      if (variant === 'form' || statusEdit === 'pick')
        return (
          <OptionPicker
            def={def}
            value={value}
            onSave={onSave}
            variant={variant}
            multi={false}
          />
        )
      // Never edited in a cell: the stage log needs a reason, so M opens
      // Move stage on the record. Here it only reads, and names M only
      // where the record has it.
      return (
        <span
          className={cn(
            'flex min-w-0 items-center',
            variant === 'field' ? 'h-8 px-2' : 'h-full px-1',
          )}
          title={
            statusEdit === 'move' ? 'Move stage from the record (M)' : undefined
          }
        >
          {value == null || value === '' ? (
            <EmptyDash />
          ) : (
            <OptionChip def={def} id={value} />
          )}
        </span>
      )
    case 'select':
      return (
        <OptionPicker
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          multi={false}
        />
      )
    case 'multi_select':
      return (
        <OptionPicker
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          multi
        />
      )
    case 'email':
    case 'domain':
    case 'phone':
      // A person's emails, a company's domains, a list of phones.
      if (def.options?.multi)
        return (
          <MultiTextPicker
            def={def}
            value={value}
            onSave={onSave}
            variant={variant}
            stored={stored}
          />
        )
      return (
        <TextLikeEditor
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          stored={stored}
        />
      )
    case 'checkbox':
      return (
        <Checkbox
          checked={Boolean(value)}
          onCheckedChange={(next) => onSave(next)}
          aria-label={def.name}
          className={cn(variant === 'field' && 'ml-2')}
        />
      )
    case 'rating': {
      const max = def.options?.max ?? 5
      const current = typeof value === 'number' ? value : 0
      return (
        // Squares, not stars: ink for the rating, outlined for the rest,
        // pine while a hover previews.
        <div
          className={cn(
            'flex items-center gap-2',
            variant === 'field' && 'h-8 px-2',
            variant === 'form' && 'h-8',
          )}
          role="radiogroup"
          aria-label={def.name}
        >
          <span className="flex items-center gap-0.5">
            {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
              <button
                key={n}
                type="button"
                role="radio"
                aria-checked={current === n}
                aria-label={`${n} of ${max}`}
                onClick={() => onSave(current === n ? null : n)}
                className="focus-ring flex size-3 items-center justify-center"
              >
                <span
                  className={cn(
                    'block size-2 transition-colors duration-150',
                    n <= current
                      ? 'bg-hairline'
                      : 'border border-hairline bg-paper',
                    'hover:border-primary hover:bg-primary',
                  )}
                />
              </button>
            ))}
          </span>
          {current > 0 ? (
            <span className="mono text-micro text-graphite">
              {current}/{max}
            </span>
          ) : (
            <EmptyDash />
          )}
        </div>
      )
    }
    case 'date':
      return variant !== 'form' ? (
        <DateCellEditor
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
        />
      ) : (
        <TextLikeEditor
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
        />
      )
    default:
      return (
        <TextLikeEditor
          def={def}
          value={value}
          onSave={onSave}
          variant={variant}
          stored={stored}
        />
      )
  }
}

/**
 * A date in a table cell or a property row reads as the day until clicked,
 * then hands over to the native control with its picker open.
 * - `<input type="date">` at rest prints a `mm/dd/yyyy` skeleton and a picker
 *   glyph in every empty row, where every other empty value is an em dash.
 * - In a form the native control is right as it is.
 */
function DateCellEditor({ def, value, onSave, variant }: Props) {
  const [editing, setEditing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const stored = value == null ? '' : String(value)
  const { today } = useClock()

  useEffect(() => {
    if (!editing) return
    // The click that opened the editor is the activation `showPicker` needs.
    try {
      input.current?.showPicker()
    } catch {
      // No picker to show (an older engine, or no activation): typing works.
    }
  }, [editing])

  if (editing) {
    return (
      <input
        ref={input}
        type="date"
        defaultValue={stored}
        autoFocus
        aria-label={def.name}
        onBlur={(e) => {
          setEditing(false)
          if (e.target.value !== stored) onSave(e.target.value || null)
        }}
        onKeyDown={(e) => {
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- React types a key event's target as EventTarget; the handler is on the input itself
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') setEditing(false)
        }}
        className={cn(
          'w-full min-w-0 bg-transparent text-ui',
          variant === 'cell'
            ? 'focus-ring-inset h-full rounded-md px-1'
            : cn(boxChrome(variant), 'focus:border-rule'),
        )}
      />
    )
  }

  return (
    <button
      type="button"
      aria-label={def.name}
      onClick={() => setEditing(true)}
      className={cn(
        'w-full text-ui',
        // A cell's day right-aligns under its head, as `numeric` does; a
        // button would centre it in a property row.
        variant === 'cell'
          ? 'focus-ring-inset h-full rounded-md px-1 numeric'
          : cn(boxChrome(variant), 'tabular text-left'),
      )}
    >
      {stored ? formatDay(stored.slice(0, 10), today) || stored : <EmptyDash />}
    </button>
  )
}

function TextLikeEditor({ def, value, onSave, variant, stored = true }: Props) {
  const display = value == null ? '' : String(value)
  const [draft, setDraft] = useState(display)
  const [focused, setFocused] = useState(false)
  const committed = useRef(display)
  useEffect(() => {
    setDraft(display)
    committed.current = display
  }, [display])
  // A number with a precision setting reads formatted (grouping, fixed
  // decimals) until it's being edited, and so does money — `$150,000` in the
  // attribute's own currency, not `150000`. The stored number is untouched;
  // focus hands back the raw figure to edit.
  const precision = def.type === 'number' ? def.options?.precision : undefined
  const currency =
    def.type === 'currency' ? (def.options?.code ?? 'USD') : undefined
  // A phone is stored in E.164 and reads grouped until it is edited.
  const phone = def.type === 'phone'
  const formatted =
    (precision !== undefined || currency !== undefined || phone) && !focused
  const atRest = (raw: string): string => {
    if (phone) return formatPhone(raw)
    if (currency === undefined) return formatNumber(raw, precision)
    const n = Number(raw)
    return raw.trim() === '' || !Number.isFinite(n)
      ? raw
      : fmtMoney(n, currency)
  }

  function commit() {
    if (draft === committed.current) return
    committed.current = draft
    if (draft.trim() === '') return onSave(null)
    if (def.type === 'number' || def.type === 'currency') {
      const n = Number(draft)
      return onSave(Number.isFinite(n) ? n : null)
    }
    // Formatted on blur; a non-number goes to the write path, which names the shape.
    if (phone) {
      const e164 = toE164(draft)
      if (e164 !== null) {
        setDraft(e164)
        committed.current = e164
      }
      return onSave(e164 ?? draft.trim())
    }
    onSave(draft.trim())
  }

  const inputType =
    def.type === 'date'
      ? 'date'
      : formatted
        ? 'text'
        : def.type === 'number' || def.type === 'currency'
          ? 'number'
          : 'text'
  // A phone offers the ITU codes on focus until one is in.
  const codes = useCallingCodes({
    draft,
    active: phone && focused,
    onPick: setDraft,
  })
  const figures = def.type === 'number' || def.type === 'currency'
  // Not a placeholder: that would take the input's face, mono for a figure.
  // A native date control draws its own empty skeleton.
  const dash = draft === '' && !focused && inputType !== 'date'

  // In a property row a text value is prose: it wraps and the row grows.
  const prose = variant === 'field' && def.type === 'text'
  // A mono value in a property row prints cut in the middle at rest, the
  // input over it holding the whole value for the click that edits it.
  const monoRow = variant === 'field' && MONO_VALUE_TYPES.has(def.type)
  const href = variant === 'field' && def.type === 'url' ? webHref(draft) : null
  // A single url, email, domain or phone copies as a multi-valued one does;
  // a form or a value no record holds has none, and the url's ↗ goes with
  // the copy.
  const copyable =
    variant !== 'form' && stored && MONO_VALUE_TYPES.has(def.type)
  const [copied, copy] = useCopiedValue()
  const area = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = area.current
    if (el === null) return
    el.style.height = 'auto'
    // scrollHeight leaves out the 1px border top and bottom.
    el.style.height = `${String(el.scrollHeight + 2)}px`
  }, [draft, prose])

  // Esc reverts: the blur it causes must not commit the draft it threw away.
  const reverting = useRef(false)
  const keys = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === 'Enter') {
      // A newline is not a value here; Enter commits as it does in a field.
      if (prose) e.preventDefault()
      e.currentTarget.blur()
    }
    if (e.key === 'Escape') {
      reverting.current = true
      setDraft(committed.current)
      e.currentTarget.blur()
    }
  }
  const leave = () => {
    setFocused(false)
    if (reverting.current) reverting.current = false
    else commit()
  }
  const chrome = cn(
    'w-full min-w-0 bg-transparent text-ui',
    // A column of figures right-aligns; a property row's value lane is
    // left-aligned like every other value.
    figures && (variant === 'cell' ? 'numeric' : 'tabular'),
    variant !== 'cell'
      ? // ↵ commits, esc reverts; the reticle on focus.
        cn(boxChrome(variant), 'focus:border-rule')
      : // Inset inside a cell: an offset ring would be clipped by the
        // table's scroll container and overlap the neighbouring column.
        'focus-ring-inset h-full rounded-md px-1',
  )

  const field = prose ? (
    <textarea
      ref={area}
      rows={1}
      value={draft}
      aria-label={def.name}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={leave}
      onKeyDown={keys}
      className={cn(
        chrome,
        'block h-auto min-h-8 resize-none overflow-hidden py-1.25 leading-5 break-words',
      )}
    />
  ) : (
    <input
      type={inputType}
      inputMode={def.type === 'number' ? 'decimal' : phone ? 'tel' : undefined}
      {...(phone ? codes.inputProps : {})}
      value={formatted ? atRest(draft) : draft}
      aria-label={def.name}
      {...(monoRow && draft !== '' ? { title: draft } : {})}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={leave}
      onKeyDown={(e) => {
        if (phone && codes.onKeyDown(e)) return
        keys(e)
      }}
      className={cn(
        chrome,
        monoRow && 'absolute inset-0 mono text-label',
        // At rest the cut print below shows through.
        monoRow && !focused && draft !== '' && 'text-transparent',
      )}
    />
  )
  const shown = phone
    ? atRest(draft)
    : def.type === 'url'
      ? urlAtRest(draft)
      : draft
  const box = (
    <span
      className={cn(
        'relative flex min-w-0',
        variant === 'cell' ? 'h-full w-full' : 'grow',
      )}
    >
      {monoRow ? (
        // In flow, so the row measures the value it prints, not the input.
        <span
          aria-hidden
          data-value-at-rest
          className={cn(
            'pointer-events-none flex h-8 min-w-0 items-center border border-transparent px-2 mono text-label',
            (focused || draft === '') && 'invisible',
          )}
        >
          <MiddleCut text={shown} />
        </span>
      ) : null}
      {phone ? (
        <Popover open={codes.open}>
          <PopoverAnchor asChild>{field}</PopoverAnchor>
          <PopoverContent
            align="start"
            className="w-64 p-0"
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {codes.list}
          </PopoverContent>
        </Popover>
      ) : (
        field
      )}
      {dash ? (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-0 flex items-center',
            DASH_INSET[variant],
            // Under a figures head, where the figure would print.
            figures && variant === 'cell' && 'justify-end',
          )}
        >
          <EmptyDash />
        </span>
      ) : null}
    </span>
  )
  if (!copyable) return box
  // One shape with or without the link and the copy: wrapping the box only
  // once the draft reads as a value would remount the input mid-typing.
  return (
    <span
      className={cn(
        'group/pick flex w-full min-w-0 items-center gap-1',
        variant === 'cell' && 'h-full pr-1',
      )}
    >
      {box}
      {href === null ? null : (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${def.name}`}
          title={href}
          className="focus-ring flex size-6 shrink-0 items-center justify-center text-ui text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground"
        >
          ↗
        </a>
      )}
      {/* After the link, so ↗ stays beside the value and the copy takes the
          lane's end. Shown once a value is stored; it copies the draft,
          which is what the blur from a click here has just written. */}
      {display === '' ? null : (
        <CopyAfter
          label={shown === '' ? display : shown}
          held={copied !== null}
          onCopy={() => copy(draft.trim() === '' ? display : draft.trim())}
        />
      )}
    </span>
  )
}

function RecordRefPicker({ def, value, onSave, variant, refNames }: Props) {
  const multi = Boolean(def.options?.multi)
  const targetKind = def.options?.targetKind ?? 'company'
  // A custom-object target: search that object's records, not a kind.
  const targetObjectId = def.options?.targetObjectId
  const selected: Array<string> = multi
    ? Array.isArray(value)
      ? value.map(String)
      : []
    : value == null
      ? []
      : [String(value)]
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<
    Array<{ id: string; name: string; kind: string }>
  >([])

  useEffect(() => {
    if (!query.trim()) return setResults([])
    let alive = true
    const t = setTimeout(() => {
      void (async () => {
        const r = await searchEntities({
          data: targetObjectId
            ? { q: query, objectId: targetObjectId }
            : { q: query, kinds: [targetKind] },
        })
        if (alive) setResults(r)
      })()
    }, 200)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [query, targetKind, targetObjectId])

  const targetLabel = targetObjectId ? 'records' : targetKind
  const mark = (name: string) =>
    targetKind === 'person' && !targetObjectId ? (
      <InitialsMark name={name} size="xs" outline />
    ) : (
      <DitherMark size={12} />
    )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={def.name}
        className={cn(
          'group/pick flex min-w-0 items-center gap-1 text-left',
          variant !== 'cell'
            ? pickerChrome(variant)
            : 'focus-ring-inset h-full w-full rounded-md px-1',
        )}
      >
        <span
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1',
            // A cell is one 36px line: its chips clip rather than wrap.
            variant === 'cell' ? 'overflow-hidden' : 'flex-wrap',
          )}
        >
          {selected.length === 0 ? (
            <EmptyDash />
          ) : (
            selected.map((id) => (
              <span
                key={id}
                title={refName(refNames, id)}
                className="flex h-5 items-center gap-1.5 truncate border border-rule bg-paper px-1.5 text-label font-medium"
              >
                {mark(refName(refNames, id))}
                {refName(refNames, id)}
              </span>
            ))
          )}
        </span>
        <ChevronDown className="size-4 shrink-0 text-graphite opacity-0 transition-opacity group-hover/pick:opacity-100 group-focus-visible/pick:opacity-100 group-data-[state=open]/pick:opacity-100" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <div className="p-1.5">
          <Input
            value={query}
            autoFocus
            placeholder={`Search ${targetLabel}…`}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            className="h-7 text-label"
          />
        </div>
        {results.map((r) => (
          <DropdownMenuItem
            key={r.id}
            icon={mark(r.name)}
            onSelect={() => {
              if (multi) {
                if (!selected.includes(r.id)) onSave([...selected, r.id])
              } else {
                onSave(r.id)
              }
              setQuery('')
            }}
          >
            {r.name}
          </DropdownMenuItem>
        ))}
        {selected.length > 0 ? (
          <DropdownMenuItem
            icon={<icon.clear />}
            onSelect={() => onSave(null)}
            className={cn(
              'text-graphite',
              def.options?.required && !multi && 'hidden',
            )}
          >
            Clear
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The noun a multi-value field's add row names: `Add domain`. */
const MULTI_NOUN: Readonly<Record<string, string>> = {
  domain: 'domain',
  email: 'email',
  phone: 'phone',
  url: 'URL',
}

/**
 * Where a value leads: a site in a new tab, an address or a number in the
 * mail or phone app.
 */
function openHref(type: string, v: string): { href: string; web: boolean } {
  if (type === 'email') return { href: `mailto:${v}`, web: false }
  if (type === 'phone') return { href: `tel:${v}`, web: false }
  if (type === 'url') return { href: webHref(v) ?? `https://${v}`, web: true }
  return { href: `https://${v}`, web: true }
}

/** How long `Copied` holds before the tooltip lets go. */
const COPIED_MS = 1000

/** Copies a value and names it as just copied for a moment. */
function useCopiedValue(): [string | null, (text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
    },
    [],
  )
  return [
    copied,
    (text) => {
      navigator.clipboard.writeText(text).then(
        () => {
          setCopied(text)
          if (timer.current !== null) clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(null), COPIED_MS)
        },
        () => toast.error('Could not copy'),
      )
    },
  ]
}

/** A lane button's name on hover, and `Copied` while a copy holds it open. */
function LaneTip({
  label,
  held = false,
  children,
}: {
  label: string
  held?: boolean
  children: ReactElement
}) {
  const [hover, setHover] = useState(false)
  return (
    <Tooltip open={held || hover} onOpenChange={setHover}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{held ? 'Copied' : label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The copy after a value off the menu, in a cell or a property row: shown
 * while its `group/pick` is hovered or holds focus, so nothing reflows. The
 * caller owns the copy, so one copy at a time says `Copied`.
 */
function CopyAfter({
  label,
  held,
  onCopy,
}: {
  label: string
  held: boolean
  onCopy: () => void
}) {
  return (
    <LaneTip label="Copy" held={held}>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={onCopy}
        className="focus-ring pointer-events-auto flex size-4 shrink-0 items-center justify-center text-graphite opacity-0 transition-opacity duration-150 group-focus-within/pick:opacity-100 group-hover/pick:opacity-100 hover:text-foreground focus-visible:opacity-100"
      >
        <icon.copy className="size-4" />
      </button>
    </LaneTip>
  )
}

/** Hands focus to the next row (or the one before) as `row` leaves the menu. */
function focusNeighbour(row: Element | null) {
  const items = [
    ...(row?.parentElement?.querySelectorAll<HTMLElement>(
      ':scope > [role="menuitem"]',
    ) ?? []),
  ]
  const i = row instanceof HTMLElement ? items.indexOf(row) : -1
  if (i < 0) return
  const next = i + 1 < items.length ? items.at(i + 1) : items.at(i - 1)
  if (next !== row) next?.focus()
}

/**
 * A multi-valued `email` / `domain` / `phone`: every value printed, and a
 * menu of one row per value ending on `+ Add <noun>`.
 * - A row copies its value on click or ↵; its lane holds Copy, Open ↗ and
 *   Remove, and ⌫ removes. A remove is written at once with an Undo that
 *   puts the value back where it was in the list as it then stands.
 * - Off the menu, in a cell or a property row, a copy sits after the value
 *   in the lane the chevron would take, so nothing reflows on hover.
 * - The list shown is the one last written, so a removed row goes before
 *   the write returns; a new `value` from the caller replaces it.
 * The write path cleans, de-duplicates and — on an identity attribute —
 * claims every element. A phone is added in E.164 and shown grouped.
 */
function MultiTextPicker({
  def,
  value,
  onSave,
  variant,
  stored = true,
}: Props) {
  const [selected, setSelected] = useState<Array<string>>(() =>
    Array.isArray(value) ? value.map(String) : [],
  )
  // What Undo writes against: the list at the moment it is pressed.
  const latest = useRef(selected)
  useEffect(() => {
    const next = Array.isArray(value) ? value.map(String) : []
    latest.current = next
    setSelected(next)
  }, [value])
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [focused, setFocused] = useState(false)
  const [adding, setAdding] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  // Set when Esc closes the input, so the add row takes focus back.
  const refocusAdd = useRef(false)
  // The key typed on a row that opened the input. It lands once the input
  // has focus, so the caret sits after it as it would have.
  const typed = useRef('')
  useEffect(() => {
    if (!adding || typed.current === '') return
    setDraft(typed.current)
    typed.current = ''
  }, [adding])
  const [copied, copy] = useCopiedValue()
  // Its own, so a copy made in the menu does not also say so behind it.
  const [copiedOutside, copyOutside] = useCopiedValue()
  const phone = def.type === 'phone'
  const shown = (v: string) => (phone ? formatPhone(v) : v)
  const noun = MULTI_NOUN[def.type] ?? def.name.toLowerCase()
  const Noun = attributeIcon(def)
  const codes = useCallingCodes({
    draft,
    active: phone && focused,
    onPick: setDraft,
  })
  // A cell shows a list's first phone, a mono +N counting the rest; a
  // property row prints every value, one to a line.
  const chips = phone && variant === 'cell' ? selected.slice(0, 1) : selected
  const more = selected.length - chips.length
  const first = chips.at(0)
  const lines = variant === 'field'
  // A form, or a value no record holds, keeps the chevron and no copy.
  const copyable = variant !== 'form' && stored

  function write(next: Array<string>) {
    latest.current = next
    setSelected(next)
    onSave(next.length === 0 ? null : next)
  }

  function add() {
    const raw = draft.trim()
    if (raw === '') return
    const next = phone ? toE164(raw) : raw
    if (next === null) {
      setProblem(phoneProblem(raw))
      return
    }
    setDraft('')
    setProblem(null)
    if (!latest.current.includes(next)) write([...latest.current, next])
  }

  function remove(v: string) {
    const at = latest.current.indexOf(v)
    if (at < 0) return
    write(latest.current.filter((s) => s !== v))
    toast(`Removed ${shown(v)}`, {
      action: {
        label: 'Undo',
        onClick: () => {
          const now = latest.current
          if (now.includes(v)) return
          write([...now.slice(0, at), v, ...now.slice(at)])
        },
      },
    })
  }

  const copyAfter = (v: string) =>
    copyable ? (
      <CopyAfter
        label={shown(v)}
        held={copiedOutside === v}
        onCopy={() => copyOutside(v)}
      />
    ) : null

  const printed = (
    <span
      className={cn(
        'flex min-w-0 flex-1 gap-1',
        lines
          ? 'flex-col items-stretch'
          : // A cell is one 36px line: its chips clip rather than wrap.
            variant === 'cell'
            ? 'items-center overflow-hidden'
            : 'flex-wrap items-center',
        // Over the trigger, which takes every click the copies do not.
        copyable && 'pointer-events-none relative',
      )}
    >
      {selected.length === 0 ? (
        <EmptyDash />
      ) : (
        chips.map((v) => (
          <span key={v} className="flex min-w-0 items-center gap-1">
            {lines ? (
              // Bare at rest: the value is the mark, no chip around it.
              <MiddleCut text={shown(v)} className="mono text-label" />
            ) : (
              <span className="flex h-5 items-center truncate border border-rule bg-paper px-1.5 mono text-label">
                {shown(v)}
              </span>
            )}
            {def.options?.identityKey !== undefined &&
            isNonIdentityValue(def.options.identityKey, v) ? (
              <SharedInboxMark />
            ) : null}
            {/* A property row copies each line; a cell copies its first. */}
            {lines ? copyAfter(v) : null}
          </span>
        ))
      )}
      {more > 0 ? (
        <span className="mono text-micro text-graphite">+{more}</span>
      ) : null}
    </span>
  )

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // An empty field has nothing to read: it opens straight to typing.
        setAdding(open && latest.current.length === 0)
        setDraft('')
        setProblem(null)
      }}
    >
      {copyable ? (
        <span
          className={cn(
            'group/pick relative flex min-w-0 items-center gap-1',
            variant === 'cell'
              ? 'h-full w-full px-1'
              : 'min-h-8 w-full rounded-md border border-transparent px-2 py-1 transition-colors hover:border-rule has-[>[data-state=open]]:border-rule',
          )}
        >
          {/* The hit area under the print, so a copy beside a value is
              its sibling and never a button inside a button. */}
          <DropdownMenuTrigger
            aria-label={def.name}
            className={cn(
              'absolute inset-0 rounded-md',
              variant === 'cell' ? 'focus-ring-inset' : 'focus-ring',
            )}
          />
          {printed}
          {variant === 'cell' && first !== undefined ? (
            <span className="pointer-events-none relative flex shrink-0">
              {copyAfter(first)}
            </span>
          ) : null}
          {selected.length === 0 ? <span className="size-4 shrink-0" /> : null}
        </span>
      ) : (
        <DropdownMenuTrigger
          aria-label={def.name}
          className={cn(
            'group/pick flex min-w-0 items-center gap-1 text-left',
            pickerChrome(variant),
          )}
        >
          {printed}
          <ChevronDown className="size-4 shrink-0 text-graphite opacity-0 transition-opacity group-hover/pick:opacity-100 group-focus-visible/pick:opacity-100 group-data-[state=open]/pick:opacity-100" />
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align="start"
        className="w-64"
        onEscapeKeyDown={(e) => {
          // The first esc closes the add input, the second the menu.
          if (!adding) return
          e.preventDefault()
          refocusAdd.current = true
          setAdding(false)
          setDraft('')
          setProblem(null)
        }}
        onKeyDown={(e) => {
          // Typing on a row starts a value: it goes to the add input, never
          // to the menu's type-ahead.
          if (e.key.length !== 1 || e.key === ' ') return
          if (e.metaKey || e.ctrlKey || e.altKey) return
          e.preventDefault()
          const key = e.key
          setProblem(null)
          if (adding) {
            input.current?.focus()
            setDraft((d) => d + key)
          } else {
            typed.current = key
            setAdding(true)
          }
        }}
      >
        {selected.map((v) => {
          const open = openHref(def.type, v)
          return (
            <DropdownMenuItem
              key={v}
              icon={<Noun />}
              // Reading a value copies it; the menu stays for the next.
              onSelect={(e) => {
                e.preventDefault()
                copy(v)
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Backspace' && e.key !== 'Delete') return
                e.preventDefault()
                focusNeighbour(e.currentTarget)
                remove(v)
              }}
              className="group/row h-auto min-h-7 py-1"
            >
              {/* Whole, never cut: on touch, the menu is where a long value
                  is read in full. */}
              <span className="min-w-0 flex-1 mono text-label break-all">
                {shown(v)}
              </span>
              {/* A fixed lane on every row, shown on hover and while the
                  row is the keyboard's. */}
              <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 group-data-[highlighted]/row:opacity-100">
                <LaneTip label="Copy" held={copied === v}>
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={`Copy ${shown(v)}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      copy(v)
                    }}
                    className="flex size-5 items-center justify-center hover:bg-paper"
                  >
                    <icon.copy />
                  </button>
                </LaneTip>
                <LaneTip label="Open ↗">
                  <a
                    href={open.href}
                    {...(open.web
                      ? { target: '_blank', rel: 'noreferrer' }
                      : {})}
                    tabIndex={-1}
                    aria-label={`Open ${shown(v)}`}
                    onClick={(e) => e.stopPropagation()}
                    className="flex size-5 items-center justify-center hover:bg-paper"
                  >
                    <icon.openOutside />
                  </a>
                </LaneTip>
                <LaneTip label="Remove">
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={`Remove ${shown(v)}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      focusNeighbour(
                        e.currentTarget.closest('[role="menuitem"]'),
                      )
                      remove(v)
                    }}
                    className="flex size-5 items-center justify-center hover:bg-paper"
                  >
                    <icon.close className="text-destructive" />
                  </button>
                </LaneTip>
              </span>
            </DropdownMenuItem>
          )
        })}
        {adding ? (
          <div className="p-1">
            <Input
              ref={input}
              value={draft}
              autoFocus
              type={def.type === 'email' ? 'email' : phone ? 'tel' : 'text'}
              aria-label={`Add to ${def.name}`}
              aria-invalid={problem !== null}
              placeholder={
                def.type === 'email'
                  ? 'name@company.com ↵'
                  : phone
                    ? '+14155550100 ↵'
                    : 'company.com ↵'
              }
              {...(phone ? codes.inputProps : {})}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(e) => {
                setDraft(e.target.value)
                setProblem(null)
              }}
              onKeyDown={(e) => {
                // Esc reaches the menu's own handler, which closes the
                // input; every other key stays in it.
                if (e.key === 'Escape') return
                e.stopPropagation()
                if (phone && codes.onKeyDown(e)) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  add()
                }
              }}
              className="h-7 mono text-label"
            />
            {problem ? (
              <p role="alert" className="pt-1 text-label text-destructive">
                {problem}
              </p>
            ) : null}
          </div>
        ) : (
          <DropdownMenuItem
            ref={(el) => {
              if (el === null || !refocusAdd.current) return
              refocusAdd.current = false
              el.focus()
            }}
            icon={<icon.new />}
            onSelect={(e) => {
              e.preventDefault()
              setAdding(true)
            }}
          >
            Add {noun}
          </DropdownMenuItem>
        )}
        {phone && adding && codes.open ? (
          <div className="border-t border-rule">{codes.list}</div>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The quiet mark beside a role address on a person's emails. */
function SharedInboxMark() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Its tooltip still opens over a print that lets clicks through. */}
        <span className="pointer-events-auto shrink-0 mono text-micro text-graphite">
          shared inbox
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        A role address. Kept as contact data; never used to match or create a
        person.
      </TooltipContent>
    </Tooltip>
  )
}

function ActorPicker({ def, value, onSave, variant, refNames }: Props) {
  const [users, setUsers] = useState<Array<{ id: string; name: string }>>([])
  const selected = value == null ? null : String(value)

  return (
    <DropdownMenu
      onOpenChange={async (open) => {
        if (open && users.length === 0) setUsers(await listUsers())
      }}
    >
      <DropdownMenuTrigger
        aria-label={def.name}
        className={cn(
          'group/pick flex min-w-0 items-center gap-1 text-left',
          variant !== 'cell'
            ? pickerChrome(variant)
            : 'focus-ring-inset h-full w-full rounded-md px-1',
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-ui">
          {selected ? (
            <>
              <InitialsMark name={refName(refNames, selected)} size="xs" />
              <span title={refName(refNames, selected)} className="truncate">
                {refName(refNames, selected)}
              </span>
            </>
          ) : (
            <EmptyDash />
          )}
        </span>
        <ChevronDown className="size-4 shrink-0 text-graphite opacity-0 transition-opacity group-hover/pick:opacity-100 group-focus-visible/pick:opacity-100 group-data-[state=open]/pick:opacity-100" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {users.map((u) => (
          <DropdownMenuItem
            key={u.id}
            icon={<InitialsMark name={u.name} size="xs" />}
            onSelect={() => onSave(u.id)}
          >
            {u.name}
          </DropdownMenuItem>
        ))}
        {selected ? (
          <DropdownMenuItem
            icon={<icon.clear />}
            onSelect={() => onSave(null)}
            className="text-graphite"
          >
            Clear
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function OptionPicker({
  def,
  value,
  onSave,
  variant,
  multi,
}: Props & { multi: boolean }) {
  const opts = liveOptions(def)
  const selected: Array<string> = multi
    ? Array.isArray(value)
      ? value.map(String)
      : []
    : value == null
      ? []
      : [String(value)]
  // A held archived tag can only be dropped, never re-asserted: the cleanup
  // path for a multi-select is unchecking it, so it stays in the menu greyed.
  const heldArchived = multi
    ? selected.filter((id) => optionState(def, id).archived)
    : []

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={def.name}
        className={cn(
          'group/pick flex min-w-0 items-center gap-1 text-left',
          variant !== 'cell'
            ? pickerChrome(variant)
            : 'focus-ring-inset h-full w-full rounded-md px-1',
        )}
      >
        <span
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1',
            // A cell is one 36px line: its chips clip rather than wrap.
            variant === 'cell' ? 'overflow-hidden' : 'flex-wrap',
          )}
        >
          {selected.length === 0 ? (
            <EmptyDash />
          ) : (
            selected.map((id) => (
              <OptionChip
                key={id}
                def={def}
                id={id}
                {...(variant === 'field'
                  ? { title: optionLabel(def, id) }
                  : {})}
              />
            ))
          )}
        </span>
        <ChevronDown className="size-4 shrink-0 text-graphite opacity-0 transition-opacity group-hover/pick:opacity-100 group-focus-visible/pick:opacity-100 group-data-[state=open]/pick:opacity-100" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
        {multi
          ? [
              ...opts.map((o) => (
                <DropdownMenuCheckboxItem
                  key={o.id}
                  checked={selected.includes(o.id)}
                  onCheckedChange={(checked) => {
                    const next = checked
                      ? [...selected, o.id]
                      : selected.filter((s) => s !== o.id)
                    onSave(next.length === 0 ? null : next)
                  }}
                >
                  <OptionChip def={def} id={o.id} />
                </DropdownMenuCheckboxItem>
              )),
              ...heldArchived.map((id) => (
                <DropdownMenuCheckboxItem
                  key={id}
                  checked
                  onCheckedChange={() => {
                    const next = selected.filter((s) => s !== id)
                    onSave(next.length === 0 ? null : next)
                  }}
                >
                  <OptionChip def={def} id={id} />
                </DropdownMenuCheckboxItem>
              )),
            ]
          : [
              ...opts.map((o) => (
                <DropdownMenuItem
                  key={o.id}
                  icon={<MenuCheck checked={selected.includes(o.id)} />}
                  onSelect={() => onSave(o.id)}
                >
                  <OptionChip def={def} id={o.id} />
                </DropdownMenuItem>
              )),
              selected.length > 0 ? (
                <DropdownMenuItem
                  key="__clear"
                  icon={<icon.clear />}
                  onSelect={() => onSave(null)}
                  className="text-graphite"
                >
                  Clear
                </DropdownMenuItem>
              ) : null,
            ]}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
