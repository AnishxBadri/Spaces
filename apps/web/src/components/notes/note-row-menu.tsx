import { useState } from 'react'
import { Star, icon } from '#/components/icons'
import { FileUnderPanel } from '../files/file-under'
import { MENU_RULE, MoreMenu } from '../ui/more-menu'
import type { MoreMenuEntry } from '../ui/more-menu'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { noteFileUnder } from '#/lib/notes/file-under-writes'

/**
 * A Notes-page row's or leaf's `···`: `Star` (or `Unstar`), `File under…`,
 * Open in new tab, Copy link, a rule, then `Delete…`.
 */

/**
 * The row's items; `onStar` flips the reader's star, `onFileUnder` opens
 * the popover, `onDelete` the confirm.
 */
export function noteRowMenuItems(
  row: Pick<NotesListRow, 'id' | 'starredAt'>,
  handlers: {
    onStar: () => void
    onFileUnder: () => void
    onDelete: () => void
  },
): Array<MoreMenuEntry> {
  const page = `/notes/${row.id}`
  return [
    {
      label: row.starredAt === null ? 'Star' : 'Unstar',
      icon: <Star />,
      // The row and the leaf bind it while they hold focus.
      hint: 'S',
      onSelect: handlers.onStar,
    },
    {
      label: 'File under…',
      icon: <icon.fileIn />,
      opens: true,
      onSelect: handlers.onFileUnder,
    },
    { label: 'Open in new tab', icon: <icon.openOutside />, href: page },
    {
      label: 'Copy link',
      icon: <icon.copyLink />,
      copy: () => new URL(page, window.location.origin).href,
    },
    MENU_RULE,
    {
      label: 'Delete…',
      icon: <icon.delete />,
      // The row binds it while it holds focus.
      hint: '⌫',
      destructive: true,
      opens: true,
      onSelect: handlers.onDelete,
    },
  ]
}

/**
 * The `···` and the `File under…` popover it opens, hung on the `···` so it
 * opens on the row; the popover stays open for several ticks.
 */
export function NoteRowMenu({
  row,
  onStar,
  onDelete,
}: {
  row: Pick<NotesListRow, 'id' | 'title' | 'starredAt'>
  /** Flips the reader's star on this note. */
  onStar: () => void
  /** Opens the page's one delete confirm for this note. */
  onDelete: () => void
}) {
  const [filing, setFiling] = useState(false)
  return (
    <Popover open={filing} onOpenChange={setFiling}>
      <PopoverAnchor asChild>
        <span className="flex">
          <MoreMenu
            variant="row"
            label={row.title}
            items={noteRowMenuItems(row, {
              onStar,
              onFileUnder: () => setFiling(true),
              onDelete,
            })}
          />
        </span>
      </PopoverAnchor>
      <PopoverContent align="end" className="w-85 p-0">
        {filing ? <FileUnderPanel source={noteFileUnder(row.id)} /> : null}
      </PopoverContent>
    </Popover>
  )
}
