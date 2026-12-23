import {
  createColumnHelper,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import type { ColumnDef, SortingState } from '@tanstack/react-table'
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { toast } from 'sonner'
import { isDerived } from '@spaces/core/attributes/relationship'
import { CORE_OBJECTS } from '@spaces/core/attributes/registry'
import type { Condition } from '@spaces/core/views/filter'
import { ValueEditor } from '#/components/attributes/value-editor'
import { icon } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { PickPopover } from '#/components/record/details-add'
import { InitialsMark } from '#/components/record/record-parts'
import type { RelationTabPanel } from '#/components/record/record-tabs'
import {
  RELATION_TABLE_KEY,
  relationRows,
  useRelationEdit,
} from '#/components/record/relation-section'
import type { RelationHalfRow } from '#/components/record/relation-section'
import { RecordLinkCell, registryColumnMeta } from '#/components/table/cells'
import { RecordTable, SortMenu } from '#/components/table/record-table'
import { ListErrorRow, ListLoadingRow } from '#/components/table/list-states'
import { statColumns } from '#/components/table/stat-columns'
import { Button } from '#/components/ui/button'
import { MoreMenu } from '#/components/ui/more-menu'
import { FilterPopover } from '#/components/views/view-bar'
import { recordPath } from '#/lib/record-path'
import { pickSearch } from '#/lib/records/pick-search'
import {
  relationTabColumns,
  relationTabSort,
  withoutPair,
} from '#/lib/records/relation-columns'
import { relationTabId } from '#/lib/records/record-tabs'
import {
  canUnlink,
  relationTabDefs,
  relationTabs,
} from '#/lib/records/relation-tabs'
import type { RelationTabSource } from '#/lib/records/relation-tabs'
import { RECORD_PAGE_SIZE } from '#/lib/views/page-size'
import type { RowStats } from '#/lib/views/stat-fields'
import { listRegistry, listRelationTable, updateRecord } from '#/lib/server-fns'

/**
 * A relationship's tab: the target object's list table inside the record's
 * folder, narrowed to the records this relationship holds.
 * - A 44px toolbar: Filter and Sort on the left, local to the tab and kept
 *   in its state (no saved views, no address), and `+ Add <noun>` on the
 *   right through the picker that lists likely records before typing.
 * - Four columns at most, whatever the target list shows or hides: the
 *   name, the list's next two (less the relationship's other half), and
 *   Last contact, which it opens sorted on, where the list has it. Cells
 *   edit as a list's do.
 * - A row's `···`: Open in a new tab, Copy link and `Remove from <name>`,
 *   which unlinks the record and never deletes it, with Undo.
 * - The rows page as a list's do (`n of total · Load n more`).
 * - Empty, it is its toolbar: `No <name> yet` and `+ Add <noun>`.
 */

/** A registry row as the tab reads it: a relationship tab's source. */
export type RelationTabDef = RelationTabSource & {
  pair: (RelationTabSource['pair'] & { slug?: string | undefined }) | null
}

/** The record whose tabs these are. */
type TabRecord = { id: string; name: string }

/**
 * Every relationship tab of a record with its view, from the record's
 * registry (derived halves included) and the resolver's halves; the rail's
 * group and the tab share each relationship's writes.
 * - `add` replaces a relationship's picker with the page's own way in (a
 *   company's Associated deals creates a deal, as its rail group does).
 */
export function useRelationTabs({
  record,
  defs,
  halves,
  add = {},
}: {
  record: TabRecord
  defs: ReadonlyArray<RelationTabDef>
  halves: ReadonlyArray<RelationHalfRow>
  add?: Readonly<Record<string, (trigger: ReactElement) => ReactNode>>
}): Array<RelationTabPanel> {
  const tabs = relationTabs(defs, halves)
  return relationTabDefs(defs).flatMap((def) => {
    const tab = tabs.find((t) => t.id === relationTabId(def.slug))
    if (!tab) return []
    return [
      {
        ...tab,
        panel: (
          <RelationTable
            key={def.slug}
            record={record}
            def={def}
            rows={relationRows(halves, def.slug, isDerived(def))}
            add={add[def.slug]}
          />
        ),
      },
    ]
  })
}

type Row = {
  id: string
  name: string
  values: Record<string, unknown>
  stats: RowStats
  createdAt: string
}

const col = createColumnHelper<Row>()

function RelationTable({
  record,
  def,
  rows: held,
  add,
}: {
  record: TabRecord
  def: RelationTabDef
  /** The records the half holds, from the page's resolver read. */
  rows: ReadonlyArray<{ id: string; name: string }>
  add?: ((trigger: ReactElement) => ReactNode) | undefined
}) {
  const queryClient = useQueryClient()
  const edit = useRelationEdit({
    recordId: record.id,
    slug: def.slug,
    name: def.name,
  })
  // A core object is named by its kind and a custom one by its id, so the
  // kind is known before the first page lands.
  const [sorting, setSorting] = useState<SortingState>(() =>
    relationTabSort(def.options.targetKind ?? 'custom'),
  )
  const [conditions, setConditions] = useState<Array<Condition>>([])
  const [filterOpen, setFilterOpen] = useState(false)
  const [picking, setPicking] = useState(false)

  const target =
    def.options.targetObjectId !== undefined
      ? { objectId: def.options.targetObjectId }
      : def.options.targetKind !== undefined
        ? { kind: def.options.targetKind }
        : null
  const registryQuery = useQuery({
    queryKey: ['relation-registry', target],
    queryFn: () =>
      target === null ? Promise.resolve([]) : listRegistry({ data: target }),
  })
  const registry = useMemo(() => registryQuery.data ?? [], [registryQuery.data])

  const sort = sorting.at(0) ?? null
  const records = useInfiniteQuery({
    // The held count is in the key, so a link made from the rail re-reads.
    queryKey: [
      RELATION_TABLE_KEY,
      record.id,
      def.slug,
      JSON.stringify(conditions),
      JSON.stringify(sort),
      held.length,
    ],
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      listRelationTable({
        data: {
          recordId: record.id,
          slug: def.slug,
          conditions,
          sort: sort === null ? null : { id: sort.id, desc: sort.desc },
          cursor: pageParam,
          limit: RECORD_PAGE_SIZE,
        },
      }),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
    // An empty relationship shows its toolbar alone and reads nothing.
    enabled: held.length > 0,
  })
  const pages = records.data?.pages
  const rows = useMemo(() => (pages ?? []).flatMap((p) => p.rows), [pages])
  const refNames = useMemo(() => {
    const out: Record<string, { name: string }> = {}
    for (const p of pages ?? []) Object.assign(out, p.refNames)
    return out
  }, [pages])
  const tableTarget = pages?.at(0)?.target ?? null
  const total = pages?.at(-1)?.total ?? 0

  const pairSlug = def.pair?.slug ?? null
  // The tab's conditions live in its state alone, so none can name the
  // pair: leaving it out of the picker is enough.
  const filterFields = useMemo(
    () => withoutPair(registry, pairSlug),
    [registry, pairSlug],
  )

  async function saveCell(entityId: string, slug: string, value: unknown) {
    try {
      await updateRecord({ data: { id: entityId, patch: { [slug]: value } } })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    }
    void queryClient.invalidateQueries({ queryKey: [RELATION_TABLE_KEY] })
  }

  const columns = useMemo(() => {
    const kind = tableTarget?.kind ?? def.options.targetKind ?? 'custom'
    const shown = relationTabColumns(kind, registry, pairSlug)
    const defs: Array<ColumnDef<Row, unknown>> = [
      col.accessor('name', {
        id: 'name',
        header:
          tableTarget === null ? def.name : capitalise(tableTarget.singular),
        size: 220,
        enableHiding: false,
        cell: (info) => {
          const row = info.row.original
          const href = recordPath({
            kind,
            id: row.id,
            objectSlug: tableTarget?.objectSlug ?? null,
          })
          const badge =
            kind === 'person' ? (
              <InitialsMark name={row.name} outline />
            ) : (
              <KindIcon
                of={{
                  kind,
                  objectLabel: tableTarget?.singular ?? null,
                  objectIcon: tableTarget?.icon ?? null,
                }}
              />
            )
          return href === null ? (
            <span className="flex min-w-0 items-center gap-2 px-1">
              {badge}
              <span className="truncate">{row.name}</span>
            </span>
          ) : (
            <RecordLinkCell to={href} name={row.name} badge={badge} />
          )
        },
      }),
      ...shown.attributes.map((d) =>
        col.accessor((r): unknown => r.values[d.slug] ?? null, {
          id: `attr:${d.slug}`,
          header: d.name,
          size: d.type === 'text' ? 180 : 140,
          meta: registryColumnMeta(d),
          cell: (info) => (
            <ValueEditor
              def={d}
              value={info.getValue()}
              variant="cell"
              refNames={refNames}
              // Only a deal has Move stage to name.
              statusEdit={kind === 'custom' ? 'read' : undefined}
              onSave={(v) => saveCell(info.row.original.id, d.slug, v)}
            />
          ),
        }),
      ),
      ...(shown.lastContact
        ? statColumns<Row>().filter((c) => c.id === 'stat:last_contact')
        : []),
    ]
    return defs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registry, refNames, tableTarget, pairSlug])

  // Sorted and filtered on the server, as a list is: the table holds pages.
  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    manualSorting: true,
    manualFiltering: true,
    getCoreRowModel: getCoreRowModel(),
    columnResizeMode: 'onChange',
  })

  // The target's singular: a core kind knows its own before the read lands.
  const targetKind = def.options.targetKind
  const noun = (
    tableTarget?.singular ??
    (targetKind === undefined ? def.name : CORE_OBJECTS[targetKind].singular)
  ).toLowerCase()
  const label = def.name.toLowerCase()
  const linked = useMemo(() => held.map((r) => r.id), [held])
  const search = useMemo(
    () => pickSearch(record.id, target, linked),
    // `target` is rebuilt each render from the def's options.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [record.id, linked, def.options.targetKind, def.options.targetObjectId],
  )
  const addButton = (
    <Button size="sm" variant="outline" data-relation-add>
      <icon.new aria-hidden />
      Add {noun}
    </Button>
  )
  const adder = add ? (
    add(addButton)
  ) : (
    <PickPopover
      trigger={addButton}
      placeholder={`Add to ${label}…`}
      eager
      search={search}
      onPick={(hit) => edit.link(hit.id)}
    />
  )
  const removable = canUnlink(def)

  const filtered = conditions.length > 0
  if (held.length === 0 && !filtered)
    return (
      <div
        data-relation-empty
        className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-rule px-3"
      >
        <span className="text-ui text-graphite">No {label} yet</span>
        {adder}
      </div>
    )

  const notice = records.isError ? (
    <ListErrorRow
      area="records"
      error={records.error}
      onRetry={() => void records.refetch()}
    />
  ) : records.data === undefined ? (
    <ListLoadingRow plural={def.name} />
  ) : undefined

  return (
    <div data-relation-tab className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-rule px-3">
        <FilterPopover
          registry={filterFields}
          conditions={conditions}
          onChange={setConditions}
          open={filterOpen}
          onOpenChange={(o) => {
            if (o) setPicking(conditions.length === 0)
            setFilterOpen(o)
          }}
          picking={picking}
          onPicking={setPicking}
        />
        <SortMenu table={table} />
        <span className="flex-1" />
        {adder}
      </div>
      <RecordTable
        frameless
        moreColumns={false}
        table={table}
        label={def.name}
        stickyColumnId="name"
        notice={notice}
        page={{
          total,
          hasMore: records.hasNextPage,
          loading: records.isFetchingNextPage,
          step: RECORD_PAGE_SIZE,
          onLoadMore: () => void records.fetchNextPage(),
        }}
        rowEnd={(row) => {
          const href = recordPath({
            kind: tableTarget?.kind ?? 'custom',
            id: row.id,
            objectSlug: tableTarget?.objectSlug ?? null,
          })
          return (
            <MoreMenu
              variant="row"
              label={row.name}
              items={[
                ...(href === null
                  ? []
                  : [
                      {
                        label: 'Open in a new tab',
                        icon: <icon.openOutside />,
                        href,
                      },
                      {
                        label: 'Copy link',
                        icon: <icon.copyLink />,
                        copy: () => new URL(href, location.origin).href,
                      },
                    ]),
                ...(removable
                  ? [
                      {
                        label: `Remove from ${label}`,
                        icon: <icon.unlink />,
                        onSelect: () => edit.unlink(row),
                      },
                    ]
                  : []),
              ]}
            />
          )
        }}
      />
    </div>
  )
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}
