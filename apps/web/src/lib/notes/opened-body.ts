import { noteBodyFromMarkdown } from '@spaces/core/notes/markdown-blocks'
import type { Json } from '@spaces/core/json'
import type { NoteBody } from '@spaces/db/schema/kinds'

/**
 * The document a note opens with. The stored document when there is one;
 * otherwise the note's text, converted from its markdown, so a note written
 * without a document (by SQL, an import, a tool) opens showing its text
 * rather than blank, where the first keystroke would save over it.
 * - "No document" is null or an empty array: the editor opens both empty.
 * - Converting writes nothing. The note is stored as it was until the
 *   member edits, and that save writes both columns from the editor.
 * - A stored document with blocks that carry no id gets them on open, so
 *   its Outline and heading numbers show; nothing is saved.
 * - `null` for a note with neither: the editor's own empty state.
 */
export function openedNoteBody(row: {
  bodyJson: NoteBody | null
  bodyMd: string
}): NoteBody | null {
  if (row.bodyJson !== null && row.bodyJson.length > 0)
    return withBlockIds(row.bodyJson)
  if (row.bodyMd.trim() === '') return row.bodyJson
  return noteBodyFromMarkdown(row.bodyMd).bodyJson
}

type JsonObject = { [key: string]: Json }

const isObject = (v: Json | undefined): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * A block with no id takes `md-<n>`, its place in reading order with
 * children after their parent: the numbering `noteBodyFromMarkdown` mints,
 * so the ids hold from one open to the next. Ids already held stay.
 */
function withBlockIds(body: NoteBody): NoteBody {
  let next = 0
  const walk = (list: ReadonlyArray<Json>): Array<Json> =>
    list.map((block) => {
      next += 1
      if (!isObject(block)) return block
      const id = typeof block.id === 'string' ? block.id : `md-${next}`
      return Array.isArray(block.children)
        ? { ...block, id, children: walk(block.children) }
        : { ...block, id }
    })
  return walk(body)
}
