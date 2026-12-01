import {
  fileNoteAgainst,
  getNoteFileUnderOptions,
  tagIntoSpace,
  unfileNoteFrom,
  untagFromSpace,
} from '#/lib/server-fns'
import type { FileUnderSource } from '#/lib/documents/file-under-writes'

/**
 * A note in the `File under…` popover: its read, and one tick's write. A
 * record is the note's `tagged_in` filing and a space its `entity_space`
 * row, each through the server fn the note's rail uses, so a filing from
 * the list and one from the page are the same row with the same History.
 */
export function noteFileUnder(noteId: string): FileUnderSource {
  return {
    id: noteId,
    read: (q) => getNoteFileUnderOptions({ data: { noteId, q } }),
    write: async (target, checked) => {
      if (target.kind === 'space') {
        const data = { entityId: noteId, spaceId: target.entityId }
        await (checked ? tagIntoSpace({ data }) : untagFromSpace({ data }))
        return
      }
      const data = { id: noteId, targetId: target.entityId }
      await (checked ? fileNoteAgainst({ data }) : unfileNoteFrom({ data }))
    },
  }
}
