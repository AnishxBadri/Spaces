import type { ReactNode } from 'react'
import { FolderGround } from '../page-header'
import { Tabs } from '../ui/tabs'
import { NOTES_TABS, notesTabLabel } from '#/lib/notes/list-view'
import type { NotesTab } from '#/lib/notes/list-view'

/**
 * The Notes page's folder bar: the tabs with their counts, then at the
 * right the places for `Filter`, the arrange menu and the search, which
 * ends on the folder's right edge. Holds no state: the tab is the page's.
 * - A tab with nothing in it stays in the bar, dimmed, with no count.
 * - Each slot is mounted once, on the bar; with none given the bar is the
 *   tabs alone.
 */
export function NotesToolbar({
  tab,
  counts,
  onTabChange,
  filter,
  arrange,
  search,
  labelId,
}: {
  tab: NotesTab
  /** Each tab's count. */
  counts: Readonly<Record<NotesTab, number>>
  onTabChange: (tab: NotesTab) => void
  /** The `Filter` control's place, before the arrange menu. */
  filter?: ReactNode
  /** The arrange menu's place (`By date`), before the search. */
  arrange?: ReactNode
  /** The search field's place, on the folder's right edge. */
  search?: ReactNode
  /** The open tab's label carries this id: the list is named by it. */
  labelId?: string | undefined
}) {
  const items = NOTES_TABS.map((t) => ({
    id: t,
    label: notesTabLabel(t),
    count: counts[t],
  }))
  const bare =
    filter === undefined && arrange === undefined && search === undefined
  return (
    <FolderGround>
      <Tabs
        label="Notes by kind"
        items={items}
        value={tab}
        onValueChange={onTabChange}
        labelId={labelId}
        flush
        trail={
          bare ? undefined : (
            <>
              <span className="flex-1" />
              {filter}
              {arrange}
              {search}
            </>
          )
        }
      />
    </FolderGround>
  )
}
