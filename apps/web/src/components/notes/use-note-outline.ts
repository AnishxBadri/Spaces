import { useCallback, useState } from 'react'
import type { NoteBody } from '@spaces/db/schema/kinds'
import { noteHeadings, sameHeadings } from '#/lib/notes/outline'
import type { NoteHeading } from '#/lib/notes/outline'

/**
 * The open note's headings, live: read from the stored body first, then
 * from the editor's document on every change it reports (`track`). The list
 * keeps its identity while the headings read the same, so typing in a
 * paragraph re-renders nothing that reads it.
 */
export function useNoteOutline(initial: NoteBody | null): {
  headings: ReadonlyArray<NoteHeading>
  track: (document: NoteBody) => void
} {
  const [headings, setHeadings] = useState<ReadonlyArray<NoteHeading>>(() =>
    noteHeadings(initial ?? []),
  )
  const track = useCallback((document: NoteBody) => {
    const next = noteHeadings(document)
    setHeadings((prev) => (sameHeadings(prev, next) ? prev : next))
  }, [])
  return { headings, track }
}
