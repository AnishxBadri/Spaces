import { useNavigate, useRouter, useSearch } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useClock } from '#/components/clock'
import { NoteEditor } from '#/components/editor/note-editor'
import type { GlossaryTerm } from '#/components/editor/glossary-decoration'
import { FileUnderButton } from '#/components/files/file-under'
import { NOTE_KIND_LABEL } from '#/components/note-kind-icon'
import { Twinkle } from '#/components/twinkle'
import { AskButton } from '#/components/ui/ask-control'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '#/components/ui/dialog'
import { OpenAsPage, WindowControls } from '#/components/ui/window-controls'
import { addMention, openAsk } from '#/lib/ask/dock-store'
import { openModalId } from '#/lib/modal-search'
import { noteFileUnder } from '#/lib/notes/file-under-writes'
import {
  getNote,
  getNoteWriteUp,
  listSpaces,
  listTermsForNote,
  noteWindowClosed,
  saveNoteAsNewVersion,
} from '#/lib/server-fns'
import type { NoteWriteUp } from '#/lib/server-fns'
import {
  NoteByline,
  NoteLetterhead,
  NoteTitleField,
  SaveWord,
} from './note-head'
import type { NoteData, SaveState } from './note-head'
import { NoteKindStamp, NoteMoreMenu, useNoteKind } from './note-menu'
import { NoteMark, noteBrand } from './note-mark'
import { VisibilitySwitch, noteFilings } from './note-rail'
import { NoteSheet } from './note-sheet'
import { SheetFilings, SheetHeadRow, SheetHeadRows } from './sheet-head-rows'
import { useCloseNoteWindow } from './note-window-nav'
import { useNoteFileDrop } from './use-note-files'
import { useNoteOutline } from './use-note-outline'
import { useNoteLeaveGuard, useNoteSave } from './use-note-save'
import {
  WriteUpActionItems,
  WriteUpLead,
  WriteUpLeaf,
  WriteUpMeetingRow,
} from './write-up-sheet'

/**
 * A note opened over the page it was opened from (`?modal=note&id=`), so
 * reading it never loses the record behind. It is the note's page sheet
 * without the rail.
 * - Head: the note's mark at the left; at the right Ask, `···`, `Open as a
 *   page`, a divider and the close.
 * - Body: on bone, the sheet with no shadow of its own (the window's lifts
 *   it). Under the title, where the page has its rail, the rows `Filed
 *   under` (with the `+` that files it further), `Written` and `Visible
 *   to`. The letterhead has no byline: `Written` is the byline. A write-up
 *   adds its date leaf, its `Meeting` row and its pending action items.
 *   The editor's floating menus mount in the window, outside the scroller,
 *   so the focus trap and pointer guard let them be used and the scroller
 *   never clips them. A file mention opens the file's window in its place
 *   (Back brings the note back), and a dropped file is filed on the note.
 * - Foot: the save word alone. It autosaves, so there is no Cancel.
 * - The close, Esc and the scrim land the last edit before the window
 *   closes; a save that fails keeps it open on `Not saved · Retry`. Back
 *   closes it at once and the last edit still lands behind it. Leaving the
 *   record waits for the last edit once the reader confirms.
 */

/**
 * The save word as the foot prints it: an untouched note is already saved,
 * so it says `Saved` from the start.
 */
export function windowSaveState(state: SaveState): SaveState {
  return state === 'idle' ? 'saved' : state
}

/**
 * The window a page opens from its URL. Closing steps back when
 * `useOpenNoteWindow` pushed it (Meetings, Today), else drops `modal` and
 * `id` and keeps the tab (a record); either way the page reloads so its
 * rows read the edit.
 */
export function NoteModal() {
  const search = useSearch({ strict: false })
  const navigate = useNavigate()
  const router = useRouter()
  const closeWindow = useCloseNoteWindow()
  const onClose = useCallback(() => {
    closeWindow()
    void router.invalidate()
  }, [closeWindow, router])
  const onOpenPage = useCallback(
    (noteId: string) =>
      void navigate({ to: '/notes/$noteId', params: { noteId } }),
    [navigate],
  )
  return (
    <NoteWindow
      id={openModalId(search, 'note')}
      onClose={onClose}
      onOpenPage={onOpenPage}
    />
  )
}

/** What the open note hands the window: its pending save, run on a close. */
type Flush = RefObject<(() => Promise<boolean>) | null>

/**
 * The window itself, open while `id` is a note's. `onClose` runs once the
 * last edit has landed; `onOpenPage` likewise, with the note's id.
 */
export function NoteWindow({
  id,
  onClose,
  onOpenPage,
}: {
  id: string | null
  onClose: () => void
  onOpenPage: (noteId: string) => void
}) {
  const flush = useRef<(() => Promise<boolean>) | null>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const leaving = useRef(false)
  const menuTookEscape = useRef(false)

  /** Lands the pending edit, then leaves; a failed save stays open. */
  const leave = useCallback(async (then: () => void) => {
    if (leaving.current) return
    leaving.current = true
    try {
      const landed = flush.current === null ? true : await flush.current()
      if (landed) then()
    } finally {
      leaving.current = false
    }
  }, [])
  const close = useCallback(
    () =>
      void leave(() => {
        // A meeting's write-up is read for action items when its window
        // first closes; the server decides whether this note is one.
        if (id !== null)
          void noteWindowClosed({ data: { id } }).catch(() => undefined)
        onClose()
      }),
    [leave, onClose, id],
  )

  return (
    <Dialog
      open={id !== null}
      onOpenChange={(open) => {
        if (open) return
        if (menuTookEscape.current) {
          menuTookEscape.current = false
          return
        }
        close()
      }}
    >
      <DialogContent
        ref={sheet}
        size="note"
        data-note-window
        aria-describedby={undefined}
        // Escape belongs to an open slash or mention menu first: the editor
        // closes its menu and the window stays. The key is left unprevented,
        // because the editor ignores a key another handler has prevented.
        onEscapeKeyDown={() => {
          menuTookEscape.current =
            sheet.current?.querySelector('.bn-suggestion-menu') != null
          queueMicrotask(() => {
            menuTookEscape.current = false
          })
        }}
        // The sheet takes focus, not its first control (Ask): the title
        // takes the caret itself when the note has none.
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          sheet.current?.focus()
        }}
      >
        {id === null ? null : (
          <NoteWindowBody
            key={id}
            id={id}
            flush={flush}
            onDone={close}
            onOpenPage={() => void leave(() => onOpenPage(id))}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** A live space as `listSpaces` reads it, enough to name its parents. */
type SpaceChoice = { id: string; name: string; parentId: string | null }

/** What the window reads: what the note's page loads. */
type WindowRead = {
  note: NoteData
  writeUp: NoteWriteUp | null
  allSpaces: ReadonlyArray<SpaceChoice>
  terms: Array<GlossaryTerm>
}

type Loaded =
  | { state: 'loading' }
  | { state: 'gone' }
  | { state: 'failed'; message: string }
  | ({ state: 'open' } & WindowRead)

/**
 * Reads the note once for the window, as its page does; a stale link is
 * `gone`. A filing or an action item decided in the window reads the note
 * and its write-up again in place, the editor kept.
 */
function NoteWindowBody({
  id,
  flush,
  onDone,
  onOpenPage,
}: {
  id: string
  flush: Flush
  onDone: () => void
  onOpenPage: () => void
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })

  useEffect(() => {
    let live = true
    Promise.all([
      getNote({ data: { id } }),
      getNoteWriteUp({ data: { id } }),
      listSpaces(),
      // A missing highlight is harmless; the note opens without it.
      listTermsForNote({ data: { noteId: id } }).catch(() => []),
    ])
      .then(([note, writeUp, allSpaces, terms]) => {
        if (!live) return
        setLoaded(
          note === null
            ? { state: 'gone' }
            : { state: 'open', note, writeUp, allSpaces, terms },
        )
      })
      .catch((err: unknown) => {
        if (live)
          setLoaded({
            state: 'failed',
            message:
              err instanceof Error ? err.message : 'Could not read the note',
          })
      })
    return () => {
      live = false
    }
  }, [id])

  const reread = useCallback(() => {
    Promise.all([getNote({ data: { id } }), getNoteWriteUp({ data: { id } })])
      .then(([note, writeUp]) => {
        setLoaded((now) =>
          now.state !== 'open' || note === null
            ? now
            : { ...now, note, writeUp },
        )
      })
      // The write landed; the rows catch up on the next open.
      .catch(() => undefined)
  }, [id])

  if (loaded.state === 'open')
    return (
      <OpenNote
        read={loaded}
        flush={flush}
        onDone={onDone}
        onOpenPage={onOpenPage}
        onChanged={reread}
      />
    )

  return (
    <>
      <WindowHead mark={null} title="Note" />
      <div
        data-note-window-state={loaded.state}
        className="flex min-h-0 flex-1 items-center justify-center bg-bone px-4"
      >
        {loaded.state === 'loading' ? (
          <Twinkle size={29} />
        ) : loaded.state === 'gone' ? (
          <p className="text-ui text-graphite">
            It was deleted, or the link is wrong.
          </p>
        ) : (
          <p role="alert" className="text-ui text-destructive">
            {loaded.message}
          </p>
        )}
      </div>
    </>
  )
}

/**
 * The window's 48px head: the note's mark at the left, the actions and the
 * close at the right. The title is the sheet's, so the window's own name is
 * for a screen reader alone.
 */
function WindowHead({
  mark,
  markName,
  title,
  children,
}: {
  mark: ReactNode
  /** What the mark says to a screen reader: the note's kind. */
  markName?: string | undefined
  title: string
  /** Ask, `···` and `Open as a page`; the close always ends the head. */
  children?: ReactNode
}) {
  return (
    <div
      data-note-window-head
      className="flex h-12 shrink-0 items-center gap-3 border-b border-hairline bg-paper px-4"
    >
      <DialogTitle className="sr-only">{title}</DialogTitle>
      <span
        data-note-window-mark
        {...(markName === undefined
          ? {}
          : { role: 'img', 'aria-label': markName })}
        className="flex shrink-0 items-center"
      >
        {mark}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        {children ?? <WindowControls />}
      </div>
    </div>
  )
}

function OpenNote({
  read,
  flush,
  onDone,
  onOpenPage,
  onChanged,
}: {
  read: WindowRead
  flush: Flush
  onDone: () => void
  onOpenPage: () => void
  /** A filing or an action item landed: the window reads them again. */
  onChanged: () => void
}) {
  const { note, writeUp, allSpaces, terms } = read
  const { today } = useClock()
  const [title, setTitle] = useState(note.title)
  const save = useNoteSave({ noteId: note.id, initialTitle: note.title })
  const kind = useNoteKind(note.id, note.kind)
  const outline = useNoteOutline(note.bodyJson)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const titleField = useRef<HTMLInputElement>(null)
  const onFileDrop = useNoteFileDrop(note.spaces)
  const fileUnder = useMemo(() => noteFileUnder(note.id), [note.id])
  useNoteLeaveGuard(save.hasPending, save.flushNow)

  const { flushNow, hasPending } = save
  useEffect(() => {
    flush.current = flushNow
    return () => {
      flush.current = null
    }
  }, [flush, flushNow])
  // Back closes the window without a word: whatever was typed still lands.
  useEffect(
    () => () => {
      if (hasPending()) void flushNow()
    },
    [flushNow, hasPending],
  )
  // A new note opens with the caret in its title.
  const untitled = note.title === ''
  useEffect(() => {
    if (untitled) titleField.current?.focus()
  }, [untitled])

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
    <>
      <WindowHead
        mark={<NoteMark kind={kind.kind} via={note.via} head />}
        markName={NOTE_KIND_LABEL[kind.kind]}
        title={title || 'Untitled'}
      >
        <AskButton
          label="Ask about this"
          onClick={() => {
            // A note is an entity like a record: Ask reads it by its id. The
            // dock stands beside the page, so the window makes way for it.
            addMention({
              kind: 'record',
              id: note.id,
              name: title || 'Untitled',
              href: `/notes/${note.id}`,
            })
            openAsk()
            onDone()
          }}
        />
        <NoteMoreMenu
          noteId={note.id}
          title={title}
          kind={kind}
          saveNewVersion={async () => {
            // The pending autosave lands first, so the copy carries the
            // latest body; if it fails there is no copy of older text.
            if (!(await save.flushNow())) return null
            const { id } = await saveNoteAsNewVersion({ data: { id: note.id } })
            return id
          }}
          // The pending edit lands before the delete is sent, so the close
          // has nothing left to save on a note that is going.
          onGone={async () => {
            await save.flushNow()
            onDone()
          }}
        />
        <WindowControls page={<OpenAsPage onClick={onOpenPage} />} />
      </WindowHead>

      <div
        data-note-window-body
        className="flex min-h-0 flex-1 overflow-y-auto bg-bone p-4"
      >
        <NoteSheet
          shadow={false}
          head={
            <NoteLetterhead
              stamp={memo ? <NoteKindStamp kind={kind} /> : null}
              {...(writeUp === null
                ? {}
                : { lead: <WriteUpLead brand={noteBrand(note.via)} /> })}
              day={writeUp?.meeting.startsAt ?? note.createdAt}
              title={
                <NoteTitleField
                  ref={titleField}
                  value={title}
                  onChange={(next) => {
                    setTitle(next)
                    save.editTitle(next)
                  }}
                />
              }
              // `Written` under the title is the byline here.
              byline={null}
              replaced={note.replacedBy !== null}
            />
          }
          headMargin={
            writeUp === null ? undefined : (
              <WriteUpLeaf writeUp={writeUp} today={today} />
            )
          }
          underTitle={
            <SheetHeadRows>
              {writeUp === null ? null : (
                <WriteUpMeetingRow writeUp={writeUp} />
              )}
              <SheetFilings
                filings={noteFilings(note, allSpaces)}
                add={
                  <FileUnderButton
                    compact
                    source={fileUnder}
                    onChange={onChanged}
                  />
                }
              />
              <SheetHeadRow name="written" label="Written">
                <NoteByline note={note} />
              </SheetHeadRow>
              <SheetHeadRow name="visible-to" label="Visible to">
                <VisibilitySwitch note={note} />
              </SheetHeadRow>
            </SheetHeadRows>
          }
          // A write-up's head closes on a single rule, whatever its kind.
          rule={memo && writeUp === null ? 'double' : 'single'}
          sections={memo ? outline.headings : []}
          editor={
            portal === null ? null : (
              <NoteEditor
                initialContent={note.bodyJson}
                terms={terms}
                onChange={onEdit}
                onFileDrop={onFileDrop}
                portalRoot={portal}
              />
            )
          }
          afterText={
            writeUp === null ? undefined : (
              <WriteUpActionItems
                items={writeUp.items}
                today={today}
                onDecided={onChanged}
              />
            )
          }
        />
      </div>

      <DialogFooter
        data-note-window-foot
        className="mx-0 mt-0 mb-0"
        note={
          <SaveWord state={windowSaveState(save.state)} onRetry={save.retry} />
        }
      />

      {/* The editor's floating menus: in the window, outside the scroller,
          and under `.prose-note`, which is what styles them. */}
      <div ref={setPortal} data-note-window-portal className="prose-note" />
    </>
  )
}
