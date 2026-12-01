import { useState } from 'react'
import { icon } from '#/components/icons'
import { FileUnderPanel } from '../files/file-under'
import { MENU_RULE, MoreMenu } from '../ui/more-menu'
import type { MoreMenuEntry } from '../ui/more-menu'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import type { NotesListRow } from '#/lib/notes/list-rows'
import { noteFileUnder } from '#/lib/notes/file-under-writes'

/**
 * A Notes-page row's `···`: `File under…`, Open in new tab, Copy link, a
 * rule, then `Delete…`. The items are one function so a verb can join at
 * the head (`Star`) without reshaping the menu.
 */

/** The row's items; `onFileUnder` opens the popover, `onDelete` the confirm. */
export function noteRowMenuItems(
  row: Pick<NotesListRow, 'id'>,
  handlers: { onFileUnder: () => void; onDelete: () => void },
): Array<MoreMenuEntry> {
  const page = `/notes/${row.id}`
  return [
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
  onDelete,
}: {
  row: Pick<NotesListRow, 'id' | 'title'>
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
