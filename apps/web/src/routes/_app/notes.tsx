import { createFileRoute, useRouter } from '@tanstack/react-router'
import { useId, useMemo } from 'react'
import { EmptyState } from '#/components/empty-state'
import { FilterChips } from '#/components/list/filter-chips'
import { useSearchText } from '#/components/list/use-search-text'
import { NewButton, SplitNewButton } from '#/components/new-button'
import {
  NotesArrange,
  NotesFilter,
  NotesSearch,
  notesAppliedFilters,
} from '#/components/notes/notes-filters'
import { useDeleteNote, useDeletingNotes } from '#/components/notes/delete-note'
import { NoteLeaf } from '#/components/notes/note-leaf'
import { NoteRowMenu } from '#/components/notes/note-row-menu'
import { NotesLedger } from '#/components/notes/notes-ledger'
import { NotesTray } from '#/components/notes/notes-tray'
import {
  NoteStarButton,
  usePendingStars,
  useToggleStar,
} from '#/components/notes/star-note'
import { NotesToolbar } from '#/components/notes/notes-toolbar'
import { Card, ListPage, PageBody, PageHeader } from '#/components/page-header'
import { useLoggedRouteError } from '#/components/record/record-parts'
import { ListErrorRow, ListLoadingRow } from '#/components/table/list-states'
import { TemplatePicker } from '#/components/templates'
import { createNote, createNoteFromTemplate, listNotes } from '#/lib/server-fns'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { notesSearch } from '#/lib/notes/list-view'
import type { NotesTab } from '#/lib/notes/list-view'
import {
  NO_NOTES_FILTERS,
  notesAddressOf,
  notesFiltersOf,
  notesFiltersOn,
} from '#/lib/notes/notes-filter'
import type {
  NotesFilters,
  NotesGroup,
  NotesSort,
} from '#/lib/notes/notes-filter'
import { notesTray } from '#/lib/notes/tray'
import { setNotesTrayOpen, useNotesTrayOpen } from '#/lib/notes/tray-open'
import { useHotkey } from '#/lib/use-hotkey'

/** The open tab: `All` when the address names none. */
const tabOf = (tab: Exclude<NotesTab, 'all'> | undefined): NotesTab =>
  tab ?? 'all'

/**
 * `/notes`: every note the reader may read, as one folder. A fixed pane:
 * the head, the tab bar and the foot stay while the rows scroll inside the
 * folder, under date bands by the day each note was last edited.
 * - The address holds the tab (`?tab=memos`), the search (`?q=`), the
 *   filters (`?vis=private&by=me`), the grouping and the sort
 *   (`?group=record&sort=title`), so reload, Back and a link land on the
 *   same list; `loaderDeps` re-runs the loader when any changes. Each is
 *   absent at its default, so the plain address stays `/notes`.
 * - The grouping is drawn here from the rows; only the sort is read.
 * - Over the bands, the tray: the reader's starred notes (or their recent
 *   ones) as leaves, drawn here from the same rows. A starred note leaves
 *   the dated list for it; a search or a filter puts it aside.
 */
export const Route = createFileRoute('/_app/notes')({
  validateSearch: notesSearch,
  loaderDeps: ({ search }) => ({
    tab: tabOf(search.tab),
    q: search.q ?? '',
    under: search.under,
    by: search.by,
    vis: search.vis,
    has: search.has,
    sort: search.sort ?? 'edited',
  }),
  loader: ({ deps }) =>
    listNotes({
      data: {
        tab: deps.tab,
        q: deps.q,
        filters: notesFiltersOf(deps),
        sort: deps.sort,
      },
    }),
  component: NotesPage,
  // Never swap the page for the pending screen on a slow read: a search, a
  // filter or a tab is a new match like any arrival, and the swap would hide
  // the search field mid-word. The page stays until the new rows land.
  pendingMs: Infinity,
  pendingComponent: NotesPending,
  errorComponent: NotesLoadFailed,
})

// A list-state row carries its own rule under it; as a card's only row the
// card's border is that rule.
const STATE_CARD = '[&>[data-list-state]]:border-b-0'

/** The list while it loads: the head with no actions yet, one loading row. */
function NotesPending() {
  return (
    <ListPage>
      <PageHeader index title="Notes" />
      <PageBody>
        <Card label="Notes" className={STATE_CARD}>
          <ListLoadingRow plural="Notes" />
        </Card>
      </PageBody>
    </ListPage>
  )
}

/** The list's read failed: the same head, one row with Retry. */
function NotesLoadFailed({ error }: { error: unknown }) {
  const router = useRouter()
  useLoggedRouteError(error)
  return (
    <ListPage>
      <PageHeader index title="Notes" />
      <PageBody>
        <Card label="Notes" className={STATE_CARD}>
          <ListErrorRow
            area="notes"
            error={error}
            onRetry={() => void router.invalidate()}
          />
        </Card>
      </PageBody>
    </ListPage>
  )
}

function NotesPage() {
  // The page's title and the open tab name the list to a screen reader.
  const titleId = useId()
  const tabId = useId()
  const loaded = Route.useLoaderData()
  const { counts, named } = loaded
  const { deleteNote, deleteDialog } = useDeleteNote()
  // A note leaves the list the moment its delete is confirmed, and moves
  // the moment it is starred or unstarred.
  const deleting = useDeletingNotes()
  const stars = usePendingStars()
  const toggleStar = useToggleStar()
  const rows = useMemo(
    () =>
      loaded.rows
        .filter((r) => !deleting.has(r.id))
        .map((r) => {
          const at = stars.get(r.id)
          return at === undefined ? r : { ...r, starredAt: at }
        }),
    [loaded.rows, deleting, stars],
  )
  const trayOpen = useNotesTrayOpen()
  const search = Route.useSearch()
  const { tab = 'all', q = '', group = 'date', sort = 'edited' } = search
  const { under, by, vis, has } = search
  // One object per address, so the panel's counts read once per change.
  const filters = useMemo(
    () => notesFiltersOf({ under, by, vis, has }),
    [under, by, vis, has],
  )
  const navigate = Route.useNavigate()
  const filtered = notesFiltersOn(filters) > 0
  /**
   * A search or a filter narrows the list: the tray steps aside for it.
   * A search also drops the bands for one flat list of hits.
   */
  const narrowed = q !== '' || filtered
  const tray = useMemo(
    () => (narrowed ? null : notesTray(rows)),
    [narrowed, rows],
  )
  // A starred note stands in the tray instead of its date band.
  const listed = useMemo(
    () => (tray === null ? rows : rows.filter((r) => r.starredAt === null)),
    [tray, rows],
  )
  const menu = (row: NotesListRow) => (
    <NoteRowMenu
      row={row}
      onStar={() => void toggleStar(row)}
      onDelete={() => void deleteNote(row)}
    />
  )

  const go = (patch: {
    tab?: Exclude<NotesTab, 'all'> | undefined
    q?: string | undefined
  }) =>
    navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
      resetScroll: false,
    })
  // A filter or an arrangement is its own history step, so Back undoes it.
  const filterBy = (next: NotesFilters) =>
    navigate({
      search: (prev) => ({ ...prev, ...notesAddressOf(next) }),
      resetScroll: false,
    })
  const arrange = (patch: {
    group?: NotesGroup | undefined
    sort?: NotesSort | undefined
  }) =>
    navigate({
      search: (prev) => ({ ...prev, ...patch }),
      resetScroll: false,
    })
  // One typed text for the search, however many fields the bar draws.
  const typed = useSearchText(
    q,
    (text) => void go({ q: text === '' ? undefined : text }),
  )
  const found =
    q === '' || !typed.settled
      ? undefined
      : `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'note' : 'notes'}`

  async function newNote() {
    const { id } = await createNote()
    void navigate({ to: '/notes/$noteId', params: { noteId: id } })
  }
  useHotkey('n', () => void newNote())

  // First run: no notes at all, whatever is typed or filtered.
  const none = counts.all === 0 && !narrowed

  return (
    <ListPage>
      <PageHeader
        title="Notes"
        titleId={titleId}
        index
        action={
          none ? null : (
            <SplitNewButton
              noun="note"
              shortcut="N"
              onNew={() => void newNote()}
              templates={(trigger) => (
                <TemplatePicker
                  kind="note"
                  trigger={trigger}
                  onPick={async (t) => {
                    const { id } = await createNoteFromTemplate({
                      data: { templateId: t.id },
                    })
                    void navigate({
                      to: '/notes/$noteId',
                      params: { noteId: id },
                    })
                  }}
                />
              )}
            />
          )
        }
      />
      {none ? (
        <EmptyState
          kind="notes"
          title="No notes yet"
          action={<NewButton noun="note" shortcut="N" onClick={newNote} />}
        />
      ) : (
        <>
          <NotesToolbar
            tab={tab}
            counts={counts}
            onTabChange={(t) => void go({ tab: t === 'all' ? undefined : t })}
            filter={
              <NotesFilter
                tab={tab}
                q={q}
                filters={filters}
                underName={named.under}
                onChange={(next) => void filterBy(next)}
              />
            }
            arrange={
              <NotesArrange
                group={group}
                sort={sort}
                onGroup={(g) =>
                  void arrange({ group: g === 'date' ? undefined : g })
                }
                onSort={(s) =>
                  void arrange({ sort: s === 'edited' ? undefined : s })
                }
              />
            }
            search={
              <NotesSearch
                text={typed.text}
                onText={typed.setText}
                found={found}
              />
            }
            labelId={tabId}
          />
          <PageBody className="min-h-0 pt-0">
            <NotesLedger
              rows={listed}
              count={rows.length}
              tray={
                tray === null ? null : (
                  <NotesTray
                    tray={tray}
                    open={trayOpen}
                    onOpenChange={setNotesTrayOpen}
                    leaf={(row) => (
                      <NoteLeaf
                        key={row.id}
                        row={row}
                        menu={menu(row)}
                        onStarKey={() => void toggleStar(row)}
                        onDeleteKey={() => void deleteNote(row)}
                      />
                    )}
                  />
                )
              }
              rowTrail={(row) => (
                <>
                  <NoteStarButton
                    title={row.title}
                    starred={row.starredAt !== null}
                    onToggle={() => void toggleStar(row)}
                  />
                  {menu(row)}
                </>
              )}
              onRowDelete={(row) => void deleteNote(row)}
              onRowStar={(row) => void toggleStar(row)}
              head={
                <FilterChips
                  filters={notesAppliedFilters(
                    filters,
                    named,
                    (next) => void filterBy(next),
                  )}
                  onClear={() => void filterBy(NO_NOTES_FILTERS)}
                />
              }
              group={group}
              sort={sort}
              flat={q !== ''}
              labelledBy={`${titleId} ${tabId}`}
              empty={
                filtered
                  ? 'Nothing matches that filter.'
                  : q !== ''
                    ? 'Nothing matches.'
                    : 'Nothing here yet.'
              }
            />
          </PageBody>
        </>
      )}
      {deleteDialog}
    </ListPage>
  )
}
