import { useNavigate, useRouter } from '@tanstack/react-router'
import { toast } from 'sonner'
import {
  createNote,
  createNoteFromTemplate,
  fileNoteAgainst,
} from '#/lib/server-fns'
import {
  DEFAULT_RECORD_TAB,
  isRecordTabParam,
  linkedRecordTab,
} from '#/lib/records/record-tabs'
import type { RecordTabId } from '#/lib/records/record-tabs'

/** The record a new note is born about, as `createNote` takes it. */
export type NoteAbout = {
  entityId: string
  label: string
  kind: string
  objectSlug?: string
}

/**
 * New note on a record, from its head or its Notes tab: the note is born
 * filed on the record and opens in its window (`?modal=note&id=`) over
 * `tab`, else over the tab that is showing, so the page under it does not
 * change. The record's rows reload so the Notes tab and its count read the
 * new note.
 */
export function useNewRecordNote(
  about: NoteAbout,
  tab?: RecordTabId | undefined,
): {
  newNote: () => Promise<void>
  fromTemplate: (templateId: string) => Promise<void>
} {
  const navigate = useNavigate()
  const router = useRouter()

  function open(id: string) {
    void navigate({
      to: '.',
      search: (prev) => ({
        ...prev,
        // Pinned, because a note's window with no tab in the link reads as
        // the Notes tab.
        tab:
          tab ??
          linkedRecordTab({
            tab: isRecordTabParam(prev.tab) ? prev.tab : undefined,
            modal: prev.modal,
          }) ??
          DEFAULT_RECORD_TAB,
        modal: 'note' as const,
        id,
      }),
      resetScroll: false,
    })
    void router.invalidate()
  }

  async function newNote() {
    try {
      const { id } = await createNote({ data: { about } })
      open(id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create note')
    }
  }

  async function fromTemplate(templateId: string) {
    try {
      const { id } = await createNoteFromTemplate({ data: { templateId } })
      // A template's note is born about nothing; this one is filed here.
      await fileNoteAgainst({ data: { id, targetId: about.entityId } })
      open(id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create note')
    }
  }

  return { newNote, fromTemplate }
}
