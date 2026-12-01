import { ClientOnly, createFileRoute } from '@tanstack/react-router'
import { useCallback, useState } from 'react'
import { useOpenFile } from '#/components/files/file-window-nav'
import { NoteEditor } from '#/components/editor/note-editor'
import {
  NoteBar,
  NoteByline,
  NoteLetterhead,
  NoteTitleField,
} from '#/components/notes/note-head'
import {
  NoteKindStamp,
  NoteMoreMenu,
  useNoteKind,
} from '#/components/notes/note-menu'
import { NotePageFrame } from '#/components/notes/note-page-frame'
import { NoteRail } from '#/components/notes/note-rail'
import { NoteSheet } from '#/components/notes/note-sheet'
import { useNoteOutline } from '#/components/notes/use-note-outline'
import { useNoteFileDrop } from '#/components/notes/use-note-files'
import {
  useNoteLeaveGuard,
  useNoteSave,
} from '#/components/notes/use-note-save'
import {
  RecordGone,
  RecordHeadPending,
  RecordLoadFailed,
} from '#/components/record/record-parts'
import { addMention, openAsk } from '#/lib/ask/dock-store'
import { fileInSpaceAction } from '#/lib/file-in-space'
import { loadNotePage } from '#/lib/notes/page-load'
import { usePageActions } from '#/lib/page-actions'
import { saveNoteAsNewVersion } from '#/lib/server-fns'

/**
 * The prose register: this page reads like a page, not a dashboard. The
 * one bar, the note as a sheet of paper (the letterhead over the text at its
 * measure), and the rail that says where the note is filed and who may read
 * it.
 */
export const Route = createFileRoute('/_app/notes_/$noteId')({
  loader: ({ params }) => loadNotePage(params.noteId),
  // The page holds the title and the editor in state: another note, such as
  // a new version, mounts fresh rather than inheriting them.
  remountDeps: ({ params }) => params.noteId,
  component: NotePage,
  pendingComponent: () => <RecordHeadPending kind="Note" />,
  notFoundComponent: () => (
    <RecordGone kind="Note" listTo="/notes" listLabel="Open Notes" />
  ),
  errorComponent: ({ error }) => <RecordLoadFailed kind="Note" error={error} />,
})

function NotePage() {
  const { note, allSpaces, terms } = Route.useLoaderData()
  const [title, setTitle] = useState(note.title)
  const save = useNoteSave({ noteId: note.id, initialTitle: note.title })
  const kind = useNoteKind(note.id, note.kind)
  const outline = useNoteOutline(note.bodyJson)
  const openFile = useOpenFile()
  const onFileDrop = useNoteFileDrop(note.spaces)
  useNoteLeaveGuard(save.hasPending, save.flushNow)

  usePageActions([
    fileInSpaceAction(
      {
        id: note.id,
        name: title || 'Untitled',
        filedIds: note.spaces.map((s) => s.id),
      },
      'note',
    ),
  ])

  // The editor's every change saves, and its headings number the margin.
  const { edit } = save
  const { track } = outline
  const onEdit = useCallback(
    (editor: Parameters<typeof edit>[0]) => {
      edit(editor)
      track(editor.document)
    },
    [edit, track],
  )

  const memo = kind.kind === 'memo'
  return (
    <NotePageFrame
      bar={
        <NoteBar
          saveState={save.state}
          onRetry={save.retry}
          onAsk={() => {
            // A note is an entity like a record: Ask reads it by its id.
            addMention({
              kind: 'record',
              id: note.id,
              name: title || 'Untitled',
              href: `/notes/${note.id}`,
            })
            openAsk()
          }}
          menu={
            <NoteMoreMenu
              noteId={note.id}
              title={title}
              kind={kind}
              saveNewVersion={async () => {
                // The pending autosave lands first, so the copy carries
                // the latest body; if it fails there is no copy of older
                // text, and the save word says so.
                if (!(await save.flushNow())) return null
                const { id } = await saveNoteAsNewVersion({
                  data: { id: note.id },
                })
                return id
              }}
            />
          }
        />
      }
      sheet={
        <NoteSheet
          head={
            <NoteLetterhead
              stamp={memo ? <NoteKindStamp kind={kind} /> : null}
              writtenAt={note.createdAt}
              title={
                <NoteTitleField
                  value={title}
                  onChange={(next) => {
                    setTitle(next)
                    save.editTitle(next)
                  }}
                />
              }
              byline={<NoteByline note={note} />}
              replaced={note.replacedBy !== null}
            />
          }
          rule={memo ? 'double' : 'single'}
          sections={memo ? outline.headings : []}
          editor={
            <ClientOnly fallback={<div className="min-h-40" />}>
              <NoteEditor
                initialContent={note.bodyJson}
                terms={terms}
                onChange={onEdit}
                onFileDrop={onFileDrop}
              />
            </ClientOnly>
          }
        />
      }
      rail={
        <NoteRail
          note={note}
          allSpaces={allSpaces}
          headings={outline.headings}
          onPreview={openFile}
        />
      }
    />
  )
}
