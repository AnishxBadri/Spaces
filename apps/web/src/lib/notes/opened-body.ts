import { noteBodyFromMarkdown } from '@spaces/core/notes/markdown-blocks'
import type { NoteBody } from '@spaces/db/schema/kinds'

/**
 * The document a note opens with. The stored document when there is one;
 * otherwise the note's text, converted from its markdown, so a note written
 * without a document (by SQL, an import, a tool) opens showing its text
 * rather than blank, where the first keystroke would save over it.
 * - "No document" is null or an empty array: the editor opens both empty.
 * - Converting writes nothing. The note is stored as it was until the
 *   member edits, and that save writes both columns from the editor.
 * - `null` for a note with neither: the editor's own empty state.
 */
export function openedNoteBody(row: {
  bodyJson: NoteBody | null
  bodyMd: string
}): NoteBody | null {
  if (row.bodyJson !== null && row.bodyJson.length > 0) return row.bodyJson
  if (row.bodyMd.trim() === '') return row.bodyJson
  return noteBodyFromMarkdown(row.bodyMd).bodyJson
}
