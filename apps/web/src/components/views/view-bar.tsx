import { Command as CommandPrimitive } from 'cmdk'
import { useEffect, useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { toast } from 'sonner'
import { ValueEditor } from '#/components/attributes/value-editor'
import type {
  RefNames,
  RegistryEntry,
} from '#/components/attributes/value-editor'
import { FolderGround } from '#/components/page-header'
import { icon } from '#/components/icons'
import { AfterSort, ToolButton } from '#/components/table/record-table'
import { Button } from '#/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '#/components/ui/dialog'
import { Input } from '#/components/ui/input'
import { Label } from '#/components/ui/label'
import { MENU_RULE, MoreMenu } from '#/components/ui/more-menu'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '#/components/ui/popover'
import { Segmented } from '#/components/ui/segmented'
import { Select, selectClasses } from '#/components/ui/select'
import { TabDivider, Tabs } from '#/components/ui/tabs'
import type { TabItem } from '#/components/ui/tabs'
import {
  PINNED_VIEWS_QUERY,
  togglePinnedView,
  usePinnedViews,
} from '#/lib/chassis-prefs'
import { countViews, deleteView, saveView } from '#/lib/server-fns'
import {
  OP_LABELS,
  isUnary,
  opsFor,
  sameJson,
  toConditionValue,
} from '@spaces/core/views/filter'
import type {
  Condition,
  ConditionOp,
  ConditionValue,
  ViewExtra,
} from '@spaces/core/views/filter'
import { viewTarget } from '@spaces/core/views/target'
import type { ViewRow, ViewSort } from '@spaces/core/writes/views/store'
import type { ViewCount } from '#/lib/views/counts'
import { FilterChips } from './filter-chips'

/**
 * Views on an object list: the saved views as folder tabs — `All` with the
 * list's total, each view with its count — then a divider, Filter and Sort
 * as icon buttons that read their state only while in use, and the search
 * box alone at the right. Under the bar, while the filter holds conditions,
 * the chips row.
 * - Save view shows only with something to save: `Save as view…` on a
 *   filtered All, `Update view` and `Reset` on a changed view. `Save as new
 *   view…` is in the view's `···`. The page owns
 * its table state and hands the bar a snapshot to compare and to save.
 * `?view=` in the URL makes a view linkable.
 * - Over a table the page never scrolls from `md` (`ListPage`), so the bar
 *   stands still; below it the bar scrolls away. `pinned` is for a page that does scroll — the Deals board —
 *   where the bar and its chips stick under the folded head bar.
 * - A dirty view — its snapshot moved off the saved one — carries a pine
 *   square after its count and prints its count at 0.
 * - The active view's `···` pins it to the sidebar (an object list's views
 *   only — the sidebar lists them under their object) and, for a view the
 *   user may edit, renames or deletes it.
 * - Object surfaces only: a shelf is not one, and has no saved views.
 */

/** The `All` tab's id; a view id is a uuid, so the two never meet. */
const ALL = 'all'

export type ViewSnapshot = {
  filter: Array<Condition>
  sort: ViewSort
  columns: Record<string, boolean>
  extra: ViewExtra
}

export function ViewBar({
  objectId,
  registry,
  views,
  counts,
  total,
  lead,
  tools,
  activeId,
  snapshot,
  onApply,
  selectView,
  onFilterChange,
  onSaved,
  canEdit,
  plural,
  refNames,
  pinned = false,
  labelId,
}: {
  /**
   * The object row this list's records belong to, or null on a surface that
   * has none (/files). `viewTarget` turns it into the surface key the
   * three view server fns take.
   */
  objectId: string | null
  registry: Array<RegistryEntry>
  views: Array<ViewRow>
  /**
   * Each saved view's record count, from `countViews` in the page's loader
   * — SQL through `compileConditions`, so every chip has its
   * number on first paint, the inactive ones included. Omitted on
   * /files, which is the one surface that is not counted: its registry
   * is synthetic and its conditions do not compile to SQL (see `countViews`).
   */
  counts?: Record<string, ViewCount>
  /** Every record on the list, unfiltered: the `All` tab's count. */
  total?: number | undefined
  /** A list's own chip, left of Filter: Deals' Stage. */
  lead?: ReactNode
  /** The table's tools — Sort, then the search box right — after Filter. */
  tools?: ReactNode
  /** the view the page is currently showing, from `?view=` */
  activeId: string | null
  /** the page's current filter/sort/columns/extra */
  snapshot: ViewSnapshot
  /** the page applies a view (or "All" when null) */
  onApply: (v: ViewRow | null) => void
  /** the page puts the view id in its URL (`?view=`) */
  selectView: (id: string | null) => void
  onFilterChange: (next: Array<Condition>) => void
  onSaved: () => void
  canEdit: (v: ViewRow) => boolean
  /** What the list is called — `Companies`; the Save view window's context. */
  plural: string
  /** Names for reference values, so a chip reads a name, not an id. */
  refNames?: RefNames | undefined
  /** Stick under the head while the page scrolls; `index` under an index head. */
  pinned?: boolean | 'index' | undefined
  /** The open view's name carries this id: the table under it names itself by it. */
  labelId?: string | undefined
}) {
  const active = views.find((v) => v.id === activeId) ?? null
  const dirty =
    active !== null &&
    !sameJson(
      {
        filter: active.filter,
        sort: active.sort,
        columns: active.columns,
        extra: active.extra,
      },
      snapshot,
    )
  const [saving, setSaving] = useState<'new' | 'rename' | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  /** The Filter popover, on the attribute picker or on the conditions. */
  const openFilter = (pick: boolean) => {
    setPicking(pick)
    setFilterOpen(true)
  }
  const pins = usePinnedViews()
  const queryClient = useQueryClient()
  /** A rename or a delete shows in the sidebar's pinned rows at once. */
  const refreshPins = () =>
    void queryClient.invalidateQueries({ queryKey: [PINNED_VIEWS_QUERY] })

  /**
   * The active chip moves with the table: while its conditions differ from
   * the saved ones, the page's current filter is counted through the same
   * server fn, keyed on the conditions the way the table's own query is.
   * Sort and column edits make the view dirty but cannot change its count,
   * so they ask nothing. `keepPreviousData` holds the last number while the
   * next is in flight rather than blanking the slot.
   */
  const live =
    active !== null &&
    objectId !== null &&
    counts !== undefined &&
    !sameJson(active.filter, snapshot.filter)
      ? { objectId, viewId: active.id, filter: snapshot.filter }
      : null
  const liveCount = useQuery({
    queryKey: ['view-count-live', live],
    queryFn: (): Promise<Record<string, ViewCount>> =>
      live
        ? countViews({
            data: {
              surface: 'object',
              objectId: live.objectId,
              viewIds: [live.viewId],
              live: { viewId: live.viewId, filter: live.filter },
            },
          })
        : Promise.resolve({}),
    enabled: live !== null,
    placeholderData: keepPreviousData,
  })
  const countOf = (id: string): ViewCount | undefined =>
    (live?.viewId === id ? liveCount.data?.[id] : undefined) ?? counts?.[id]

  async function persist(target: {
    id?: string
    name: string
    visibility: 'shared' | 'private'
  }) {
    const saved = await saveView({
      data: { ...target, ...viewTarget(objectId), ...snapshot },
    })
    if (target.id !== undefined && pins.includes(target.id)) refreshPins()
    onSaved()
    selectView(saved.id)
    return saved
  }

  async function deleteActive(view: ViewRow) {
    try {
      await deleteView({ data: { id: view.id, ...viewTarget(objectId) } })
      toast(`${view.name} deleted`)
      if (pins.includes(view.id)) refreshPins()
      onApply(null)
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete')
    }
  }

  const items: Array<TabItem<string>> = [
    { id: ALL, label: 'All', count: total },
    ...views.map((v) => {
      const count = countOf(v.id)
      const moved = v.id === activeId && dirty
      return {
        id: v.id,
        label: (
          <ViewLabel
            name={v.name}
            shared={v.visibility === 'shared'}
            count={count}
          />
        ),
        count:
          count === undefined || count.count === null ? undefined : count.count,
        // A filtered view that matched nothing says so: its 0 is the news.
        showZero: moved,
        suffix: moved ? (
          <span
            data-view-dirty
            aria-label="unsaved changes"
            className="size-1.5 shrink-0 bg-primary"
          />
        ) : undefined,
      }
    }),
  ]

  const save = (
    <SaveControls
      kind={
        active === null
          ? snapshot.filter.length > 0
            ? 'save-as'
            : null
          : dirty
            ? canEdit(active)
              ? 'update'
              : 'reset'
            : null
      }
      onSaveAs={() => setSaving('new')}
      onReset={() => {
        if (active) onApply(active)
      }}
      onUpdate={() => {
        if (!active) return
        persist({
          id: active.id,
          name: active.name,
          visibility: active.visibility,
        })
          .then(() => toast(`${active.name} updated`))
          .catch((err: unknown) =>
            toast.error(err instanceof Error ? err.message : 'Could not save'),
          )
      }}
    />
  )

  return (
    <FolderGround data-view-bar pinned={pinned}>
      <Tabs
        label="Views"
        items={items}
        value={active?.id ?? ALL}
        onValueChange={(id) =>
          onApply(id === ALL ? null : (views.find((v) => v.id === id) ?? null))
        }
        // A list's tools end in the search box, on the card's right edge.
        flush={tools !== undefined}
        labelId={labelId}
        trail={
          <>
            {active ? (
              <MoreMenu
                variant="row"
                forceMenu
                modal={false}
                align="start"
                label={`the ${active.name} view`}
                items={[
                  ...(objectId !== null
                    ? [
                        {
                          label: pins.includes(active.id)
                            ? 'Unpin from sidebar'
                            : 'Pin to sidebar',
                          icon: <icon.pin />,
                          onSelect: () => {
                            const wasPinned = pins.includes(active.id)
                            togglePinnedView(active.id)
                            toast(
                              wasPinned
                                ? `${active.name} unpinned`
                                : `${active.name} pinned to the sidebar`,
                            )
                          },
                        },
                      ]
                    : []),
                  {
                    label: 'Save as new view…',
                    icon: <icon.keep />,
                    opens: true,
                    onSelect: () => setSaving('new'),
                  },
                  MENU_RULE,
                  ...(canEdit(active)
                    ? [
                        {
                          label: 'Rename…',
                          icon: <icon.edit />,
                          opens: true,
                          onSelect: () => setSaving('rename'),
                        },
                        {
                          label: 'Delete view',
                          icon: <icon.delete />,
                          destructive: true,
                          onSelect: () => void deleteActive(active),
                        },
                      ]
                    : []),
                ]}
              />
            ) : null}
            <TabDivider />
            {lead}
            <FilterPopover
              registry={registry}
              conditions={snapshot.filter}
              onChange={onFilterChange}
              open={filterOpen}
              onOpenChange={(o) => {
                if (o) setPicking(snapshot.filter.length === 0)
                setFilterOpen(o)
              }}
              picking={picking}
              onPicking={setPicking}
            />
            {tools === undefined ? (
              save
            ) : (
              <AfterSort.Provider value={save}>{tools}</AfterSort.Provider>
            )}

            <SaveViewDialog
              open={saving !== null}
              onOpenChange={(o) => {
                if (!o) setSaving(null)
              }}
              initial={
                saving === 'rename' && active
                  ? { name: active.name, visibility: active.visibility }
                  : { name: '', visibility: 'private' }
              }
              title={saving === 'rename' ? 'Rename view' : 'Save view'}
              context={plural}
              onSubmit={async (v) => {
                await persist(
                  saving === 'rename' && active ? { id: active.id, ...v } : v,
                )
                toast(`${v.name} saved`)
                setSaving(null)
              }}
            />
          </>
        }
      />
      {snapshot.filter.length > 0 ? (
        <FilterChips
          registry={registry}
          conditions={snapshot.filter}
          refNames={refNames}
          onChange={onFilterChange}
          onAdd={() => openFilter(true)}
          onEdit={() => openFilter(false)}
        />
      ) : null}
    </FolderGround>
  )
}

/**
 * Save view, shown only with something to save: `Save as view…` on a
 * filtered All; on a changed view, `Update view` and `Reset`, or `Reset`
 * alone for a view the reader may not edit.
 */
function SaveControls({
  kind,
  onSaveAs,
  onUpdate,
  onReset,
}: {
  kind: 'save-as' | 'update' | 'reset' | null
  onSaveAs: () => void
  onUpdate: () => void
  onReset: () => void
}) {
  if (kind === null) return null
  if (kind === 'save-as')
    return (
      <Button size="sm" variant="outline" data-save-view onClick={onSaveAs}>
        Save as view…
      </Button>
    )
  return (
    <>
      {kind === 'update' ? (
        <Button size="sm" variant="outline" data-save-view onClick={onUpdate}>
          Update view
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" data-save-view onClick={onReset}>
        Reset
      </Button>
    </>
  )
}

/**
 * A view tab's label: the name, and a dash where the view cannot be
 * counted. The reasons are the tab's hover.
 */
function ViewLabel({
  name,
  shared,
  count,
}: {
  name: string
  shared: boolean
  /** undefined: this surface is not counted, so the tab prints no slot */
  count: ViewCount | undefined
}) {
  // A view the compiler cannot express prints no number — never one from a
  // partial `where` — and says why on hover.
  const notes = [
    shared ? 'Shared view' : null,
    count?.count === null ? count.reason : null,
  ].filter((t) => t !== null)
  return (
    <span
      className="flex items-center gap-2"
      {...(notes.length > 0 ? { title: notes.join(' · ') } : {})}
    >
      {name}
      {count?.count === null ? (
        <span aria-label={count.reason} className="text-graphite">
          –
        </span>
      ) : null}
    </span>
  )
}

/**
 * Conditions editor. Empty, it opens straight into the attribute picker, and
 * a pick makes the condition and puts focus on its operator. A condition
 * row reads `[attribute ▾] [is ▾] [value ▾] ×`; the value control is the
 * record's own editor for that type, so a select condition picks from the
 * same options a record does.
 */
export function FilterPopover({
  registry,
  conditions,
  onChange,
  open,
  onOpenChange,
  picking,
  onPicking,
}: {
  registry: Array<RegistryEntry>
  conditions: Array<Condition>
  onChange: (next: Array<Condition>) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The attribute picker is showing in place of the conditions. */
  picking: boolean
  onPicking: (picking: boolean) => void
}) {
  const base = useId()
  const opId = (i: number) => `${base}-op-${String(i)}`
  const [focusOp, setFocusOp] = useState<number | null>(null)
  const bySlug = useMemo(
    () => new Map(registry.map((d) => [d.slug, d])),
    [registry],
  )
  const update = (i: number, patch: Partial<Condition>) =>
    onChange(conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)))

  // A picked attribute's row has rendered: its operator takes the focus.
  useEffect(() => {
    if (focusOp === null) return
    document.getElementById(`${base}-op-${String(focusOp)}`)?.focus()
    setFocusOp(null)
  }, [focusOp, base])

  function pick(def: RegistryEntry) {
    onChange([...conditions, { slug: def.slug, op: opsFor(def.type)[0] }])
    onPicking(false)
    setFocusOp(conditions.length)
  }

  const showPicker = picking || conditions.length === 0
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <ToolButton
          active={conditions.length > 0}
          icon={icon.filter}
          label="Filter"
          data-tool="filter"
        >
          Filter
          <span className="tabular mono text-micro">{conditions.length}</span>
        </ToolButton>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className={showPicker ? 'w-60 p-0' : 'w-[28rem] p-0'}
      >
        {showPicker ? (
          <AttributePicker registry={registry} onPick={pick} />
        ) : (
          <div data-filter-conditions>
            <div className="space-y-1.5 p-3">
              {conditions.map((c, i) => {
                const def = bySlug.get(c.slug)
                const ops = def ? opsFor(def.type) : []
                return (
                  <div key={i} className="flex items-center gap-1.5">
                    {/*
                      The conditions list can outgrow the popover and
                      scroll, so the trigger takes the inset reticle (an
                      offset one would be clipped by the scroller). Fixed
                      width: a trigger that resizes with its value shifts.
                    */}
                    <Select
                      aria-label="Attribute"
                      value={c.slug}
                      onChange={(slug) => {
                        const d = bySlug.get(slug)
                        update(i, {
                          slug,
                          op: d ? opsFor(d.type)[0] : 'is',
                          value: undefined,
                        })
                      }}
                      items={registry.map((d) => ({
                        value: d.slug,
                        label: d.name,
                      }))}
                      width="content"
                      inset
                      searchPlaceholder="Search attributes…"
                      emptyLabel="No attribute matches."
                      className="w-40 shrink-0 bg-transparent"
                    />
                    {/* The items are typed `ConditionOp` by `opsFor`, so the
                        picker hands back the op the stored condition holds. */}
                    <Select
                      id={opId(i)}
                      aria-label="Operator"
                      value={c.op}
                      onChange={(op) => update(i, { op })}
                      items={ops.map((op) => ({
                        value: op,
                        label: OP_LABELS[op],
                      }))}
                      width="content"
                      className="w-36 shrink-0 bg-transparent"
                    />
                    {def && !isUnary(c.op) ? (
                      <div className="min-w-0 flex-1">
                        <ConditionValueEditor
                          def={def}
                          op={c.op}
                          value={c.value}
                          onChange={(value) => update(i, { value })}
                        />
                      </div>
                    ) : (
                      <span className="flex-1" />
                    )}
                    <button
                      type="button"
                      aria-label="Remove condition"
                      onClick={() =>
                        onChange(conditions.filter((_, j) => j !== i))
                      }
                      className="focus-ring flex size-7 shrink-0 items-center justify-center rounded-md text-ui text-graphite hover:bg-bone hover:text-foreground"
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
            <div className="flex h-11 items-center justify-between border-t border-rule bg-bone px-3">
              <Button
                size="sm"
                variant="outline"
                disabled={registry.length === 0}
                onClick={() => onPicking(true)}
              >
                Add condition
              </Button>
              <button
                type="button"
                onClick={() => onChange([])}
                className="focus-ring rounded-md text-label text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground"
              >
                Clear
              </button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** The attributes a new condition can be on, searchable; a pick adds it. */
function AttributePicker({
  registry,
  onPick,
}: {
  registry: ReadonlyArray<RegistryEntry>
  onPick: (def: RegistryEntry) => void
}) {
  const item = selectClasses({ width: 'content' }).item
  return (
    <CommandPrimitive data-attribute-picker label="Filter on" loop>
      <div className="flex h-8 items-center gap-2 border-b border-rule px-2.5">
        <span aria-hidden className="mono text-micro text-primary">
          ›
        </span>
        <CommandPrimitive.Input
          autoFocus
          placeholder="Filter on…"
          aria-label="Filter on"
          className="h-full min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-graphite"
        />
      </div>
      <CommandPrimitive.List className="max-h-72 scroll-py-1 overflow-y-auto p-1">
        <CommandPrimitive.Empty className="px-2.5 py-4 text-label text-graphite">
          No attribute matches.
        </CommandPrimitive.Empty>
        {registry.map((d) => (
          <CommandPrimitive.Item
            key={d.slug}
            value={d.slug}
            keywords={[d.name]}
            onSelect={() => onPick(d)}
            className={item}
          >
            <span className="min-w-0 flex-1 truncate">{d.name}</span>
          </CommandPrimitive.Item>
        ))}
      </CommandPrimitive.List>
    </CommandPrimitive>
  )
}

function ConditionValueEditor({
  def,
  op,
  value,
  onChange,
}: {
  def: RegistryEntry
  op: ConditionOp
  value: ConditionValue | undefined
  onChange: (v: ConditionValue | undefined) => void
}) {
  // gt/lt on a date or number, and contains on text, want a plain input —
  // the record editor's option/star pickers make no sense for a threshold.
  if (op === 'contains' || op === 'gt' || op === 'lt')
    return (
      <Input
        type={
          def.type === 'date'
            ? 'date'
            : def.type === 'text' || op === 'contains'
              ? 'text'
              : 'number'
        }
        value={value == null ? '' : String(value)}
        placeholder="Value"
        aria-label="Value"
        onChange={(e) => {
          const raw = e.target.value
          if (raw === '') return onChange(undefined)
          onChange(def.type === 'date' || op === 'contains' ? raw : Number(raw))
        }}
        className="h-8 text-ui"
      />
    )
  // A condition compares one value: a multi-select takes the single picker,
  // a multi phone the single number box.
  const single: RegistryEntry =
    def.type === 'multi_select'
      ? { ...def, type: 'select' }
      : def.type === 'phone' && def.options?.multi
        ? { ...def, options: { ...def.options, multi: false } }
        : def
  return (
    <ValueEditor
      def={single}
      value={value ?? null}
      variant="field"
      stored={false}
      onSave={(v) => onChange(toConditionValue(v))}
    />
  )
}

function SaveViewDialog({
  open,
  onOpenChange,
  initial,
  title,
  context,
  onSubmit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initial: { name: string; visibility: 'shared' | 'private' }
  title: string
  /** The list's plural, in the head beside the title. */
  context: string
  onSubmit: (v: {
    name: string
    visibility: 'shared' | 'private'
  }) => Promise<void>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="s" aria-describedby={undefined}>
        {open ? (
          <SaveViewForm
            key={`${initial.name}:${initial.visibility}`}
            initial={initial}
            title={title}
            context={context}
            onSubmit={onSubmit}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function SaveViewForm({
  initial,
  title,
  context,
  onSubmit,
}: {
  initial: { name: string; visibility: 'shared' | 'private' }
  title: string
  context: string
  onSubmit: (v: {
    name: string
    visibility: 'shared' | 'private'
  }) => Promise<void>
}) {
  const [name, setName] = useState(initial.name)
  const [visibility, setVisibility] = useState(initial.visibility)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  async function submit() {
    if (!name.trim()) return setError('Name the view.')
    setPending(true)
    try {
      await onSubmit({ name: name.trim(), visibility })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save')
    } finally {
      setPending(false)
    }
  }

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault()
          void submit()
        }
      }}
      className="space-y-4"
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{context}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="view-name">Name</Label>
        <Input
          id="view-name"
          value={name}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          placeholder="Seed-stage watchlist"
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <Segmented
        label="Visibility"
        value={visibility}
        options={[
          { id: 'private', label: 'Private' },
          { id: 'shared', label: 'Shared' },
        ]}
        onChange={setVisibility}
      />
      {error ? (
        <p role="alert" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" pending={pending} shortcut="⌘↵">
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
    </form>
  )
}
