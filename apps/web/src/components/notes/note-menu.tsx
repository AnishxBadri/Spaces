import { useNavigate, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { toast } from 'sonner'
import { ChevronDown, icon } from '#/components/icons'
import { NOTE_KIND_LABEL } from '#/components/note-kind-icon'
import { SaveAsTemplateAction } from '#/components/templates'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu'
import { MENU_RULE, MoreMenu } from '#/components/ui/more-menu'
import type { MoreMenuCheck, MoreMenuEntry } from '#/components/ui/more-menu'
import { saveNoteAsTemplate, setNoteKind } from '#/lib/server-fns'
import { useDeleteNote } from './delete-note'
import type { NoteKind } from './note-head'

const KINDS: ReadonlyArray<{ id: NoteKind; label: string }> = [
  { id: 'note', label: 'Note' },
  { id: 'memo', label: 'Memo' },
]

/**
 * The two checked kind rows, `Note` and `Memo`: the `KIND` group of the
 * note's `···`, and the whole menu of a memo's `MEMO ⌄` stamp.
 */
function noteKindEntries({
  kind,
  busy,
  onKind,
}: {
  kind: NoteKind
  busy: boolean
  onKind: (next: NoteKind) => void
}): Array<MoreMenuCheck> {
  return KINDS.map((k) => ({
    label: k.label,
    checked: k.id === kind,
    disabled: busy,
    // Choosing the checked row again is not a change.
    onCheckedChange: () => {
      if (k.id !== kind) onKind(k.id)
    },
  }))
}

/**
 * A note's kind as the reader changes it: optimistic, the row checks on the
 * click and rolls back on a refusal; the router reloads once it lands.
 * `busy` is true while a change is in flight.
 */
export function useNoteKind(noteId: string, initial: NoteKind) {
  const router = useRouter()
  const [kind, setKind] = useState(initial)
  const [busy, setBusy] = useState(false)
  async function change(next: NoteKind) {
    if (busy) return
    const previous = kind
    setKind(next)
    setBusy(true)
    try {
      await setNoteKind({ data: { id: noteId, kind: next } })
      await router.invalidate()
    } catch (e) {
      setKind(previous)
      toast.error(e instanceof Error ? e.message : 'Could not change that')
    } finally {
      setBusy(false)
    }
  }
  return { kind, busy, change }
}

/** A note's kind as `useNoteKind` holds it, shared by every control that changes it. */
export type NoteKindControl = ReturnType<typeof useNoteKind>

/**
 * A memo's solid `MEMO ⌄` stamp, which is the kind menu: its two checked
 * rows, as the `···` holds them.
 */
export function NoteKindStamp({ kind }: { kind: NoteKindControl }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-kind-stamp
          disabled={kind.busy}
          aria-label={`Kind: ${NOTE_KIND_LABEL[kind.kind]}`}
          className="focus-ring stamp gap-1 pr-1"
        >
          {NOTE_KIND_LABEL[kind.kind]}
          <ChevronDown aria-hidden className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        {noteKindEntries({
          kind: kind.kind,
          busy: kind.busy,
          onKind: (next) => void kind.change(next),
        }).map((entry) => (
          <DropdownMenuCheckboxItem
            key={entry.label}
            checked={entry.checked}
            disabled={entry.disabled === true}
            onCheckedChange={entry.onCheckedChange}
          >
            {entry.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The note head's `···`, in order: the `KIND` group of two checked rows;
 * a rule; Save as new version, Save as template…, Copy link; a rule; Delete….
 * Every verb is a callback, so the order is testable without a menu open.
 */
export function noteMenuEntries({
  kind,
  busy,
  onKind,
  onNewVersion,
  onTemplate,
  onCopyLink,
  onDelete,
}: {
  kind: NoteKind
  busy: boolean
  onKind: (next: NoteKind) => void
  onNewVersion: () => void
  onTemplate: () => void
  onCopyLink: () => void
  onDelete: () => void
}): Array<MoreMenuEntry> {
  return [
    { group: 'Kind' },
    ...noteKindEntries({ kind, busy, onKind }),
    MENU_RULE,
    {
      label: 'Save as new version',
      icon: <icon.version className="size-4" />,
      disabled: busy,
      onSelect: onNewVersion,
    },
    {
      label: 'Save as template…',
      icon: <icon.template className="size-4" />,
      opens: true,
      onSelect: onTemplate,
    },
    {
      label: 'Copy link',
      icon: <icon.copyLink className="size-4" />,
      onSelect: onCopyLink,
    },
    MENU_RULE,
    {
      label: 'Delete…',
      icon: <icon.delete className="size-4" />,
      destructive: true,
      opens: true,
      disabled: busy,
      onSelect: onDelete,
    },
  ]
}

/**
 * The note's `···` and the windows it opens.
 * - Kind is presentation and intent, never structure: a change moves one
 *   column and leaves every link, filing and the body where they were. Not
 *   gated on authorship — a shared note's genre is the team's reading of it.
 * - A new version is a copy filed where this note is, superseding it. The
 *   page writes it, because only the page holds the pending autosave that
 *   must land first; this opens the copy it hands back. When that autosave
 *   fails there is no copy, and the head's save word says why.
 * - Leaving after a delete or a new version skips the page's leave guard:
 *   the note it guards is gone or superseded.
 * - Delete is hard, no trash, and asks with the same drawn confirm as the
 *   note's row on the Notes page; on a yes the page leaves for the list.
 */
export function NoteMoreMenu({
  noteId,
  title,
  kind,
  saveNewVersion,
  onGone,
}: {
  noteId: string
  title: string
  /** The page's kind, which the letterhead's stamp changes too. */
  kind: NoteKindControl
  /**
   * Saves the pending edit, then the copy; resolves to the copy's id, or to
   * null when the pending edit did not land and no copy was made.
   */
  saveNewVersion: () => Promise<string | null>
  /**
   * Where the reader goes the moment they confirm a delete, before it is
   * sent. The page leaves for the Notes list; a window closes instead, so
   * the record behind it stays.
   */
  onGone?: (() => Promise<unknown>) | undefined
}) {
  const navigate = useNavigate()
  const { deleteNote, deleteDialog } = useDeleteNote()
  const [templating, setTemplating] = useState(false)
  const [acting, setBusy] = useState(false)
  const busy = acting || kind.busy

  async function newVersion() {
    if (busy) return
    setBusy(true)
    try {
      const id = await saveNewVersion()
      if (id === null) return
      toast.success('New version saved')
      await navigate({
        to: '/notes/$noteId',
        params: { noteId: id },
        ignoreBlocker: true,
      })
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not save a new version',
      )
    } finally {
      setBusy(false)
    }
  }

  function copyLink() {
    navigator.clipboard.writeText(window.location.href).then(
      () => toast.success('Link copied'),
      () => toast.error('Could not copy the link'),
    )
  }

  return (
    <>
      <MoreMenu
        variant="head"
        label="this note"
        forceMenu
        items={noteMenuEntries({
          kind: kind.kind,
          busy,
          onKind: (next) => void kind.change(next),
          onNewVersion: () => void newVersion(),
          onTemplate: () => setTemplating(true),
          onCopyLink: copyLink,
          onDelete: () =>
            void deleteNote(
              { id: noteId },
              onGone ?? (() => navigate({ to: '/notes', ignoreBlocker: true })),
            ),
        })}
      />
      <SaveAsTemplateAction
        entityLabel="note"
        defaultName={title}
        open={templating}
        onOpenChange={setTemplating}
        onSave={async (name) => {
          await saveNoteAsTemplate({ data: { noteId, name } })
        }}
      />
      {deleteDialog}
    </>
  )
}
