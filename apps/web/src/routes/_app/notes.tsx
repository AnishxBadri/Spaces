import { createFileRoute, useRouter } from '@tanstack/react-router'
import { useId } from 'react'
import { EmptyState } from '#/components/empty-state'
import { NewButton, SplitNewButton } from '#/components/new-button'
import { NotesLedger } from '#/components/notes/notes-ledger'
import { NotesToolbar } from '#/components/notes/notes-toolbar'
import { Card, ListPage, PageBody, PageHeader } from '#/components/page-header'
import { useLoggedRouteError } from '#/components/record/record-parts'
import { ListErrorRow, ListLoadingRow } from '#/components/table/list-states'
import { TemplatePicker } from '#/components/templates'
import { createNote, createNoteFromTemplate, listNotes } from '#/lib/server-fns'
import { notesSearch } from '#/lib/notes/list-view'
import type { NotesTab } from '#/lib/notes/list-view'
import { useHotkey } from '#/lib/use-hotkey'

/** The open tab: `All` when the address names none. */
const tabOf = (tab: Exclude<NotesTab, 'all'> | undefined): NotesTab =>
  tab ?? 'all'

/**
 * `/notes`: every note the reader may read, as one folder. A fixed pane:
 * the head, the tab bar and the foot stay while the rows scroll inside the
 * folder, under date bands by the day each note was last edited.
 * - The address holds the tab (`?tab=memos`), so reload, Back and a link
 *   land on the same list; `loaderDeps` re-runs the loader when it changes.
 */
export const Route = createFileRoute('/_app/notes')({
  validateSearch: notesSearch,
  loaderDeps: ({ search }) => ({ tab: tabOf(search.tab) }),
  loader: ({ deps }) => listNotes({ data: { tab: deps.tab } }),
  component: NotesPage,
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
            plural="Notes"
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
  const { rows, counts } = Route.useLoaderData()
  const { tab = 'all' } = Route.useSearch()
  const navigate = Route.useNavigate()

  async function newNote() {
    const { id } = await createNote()
    void navigate({ to: '/notes/$noteId', params: { noteId: id } })
  }
  useHotkey('n', () => void newNote())

  return (
    <ListPage>
      <PageHeader
        title="Notes"
        titleId={titleId}
        index
        action={
          counts.all > 0 ? (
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
          ) : null
        }
      />
      {counts.all === 0 ? (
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
            onTabChange={(t) =>
              void navigate({
                search: (prev) => ({
                  ...prev,
                  tab: t === 'all' ? undefined : t,
                }),
                replace: true,
                resetScroll: false,
              })
            }
            labelId={tabId}
          />
          <PageBody className="min-h-0 pt-0">
            <NotesLedger
              rows={rows}
              labelledBy={`${titleId} ${tabId}`}
              empty="Nothing here yet."
            />
          </PageBody>
        </>
      )}
    </ListPage>
  )
}
