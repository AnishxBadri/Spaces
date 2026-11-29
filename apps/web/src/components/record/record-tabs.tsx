import type { ReactNode } from 'react'
import { Tabs } from '#/components/ui/tabs'
import { useFolderScroll } from '#/lib/folder-scroll'
import type { TabItem } from '#/components/ui/tabs'
import { openRecordTab } from '#/lib/records/record-tabs'
import type {
  CountedRecordTab,
  RecordTab,
  RecordTabId,
} from '#/lib/records/record-tabs'
import type { RelationTab } from '#/lib/records/relation-tabs'

/**
 * A record's view: the 44px bone tab head — Overview · Notes · Interactions
 * · the relationship tabs · Files · History, each but Overview with its
 * mono count, empty ones graphite with none — over the open tab's view.
 * Tabs that do not fit fold into `More ▾`. At `xl` the bar never moves and
 * each tab scrolls inside the folder, keeping its own place; below it the
 * page scrolls and the bar pins under the folded head.
 */

const LABELS: Record<RecordTab, string> = {
  overview: 'Overview',
  notes: 'Notes',
  interactions: 'Interactions',
  files: 'Files',
  history: 'History',
}

/** A relationship tab with its view (`RelationTable`). */
export type RelationTabPanel = RelationTab & { panel: ReactNode }

export function RecordTabs({
  label,
  recordId,
  tab,
  counts,
  onTabChange,
  panels,
  relations = [],
}: {
  /** Names the tablist: the record's name. */
  label: string
  /** Whose tabs' scroll places these are; another record starts at the top. */
  recordId: string
  tab: RecordTabId
  counts: Record<CountedRecordTab, number>
  onTabChange: (tab: RecordTabId) => void
  /** Each static tab's view; only the open one mounts. */
  panels: Record<RecordTab, ReactNode>
  /** The relationship tabs, after Interactions, in attribute order. */
  relations?: ReadonlyArray<RelationTabPanel> | undefined
}) {
  const own = (id: RecordTab): TabItem<RecordTabId> =>
    id === 'overview'
      ? { id, label: LABELS[id], uncounted: true }
      : { id, label: LABELS[id], count: counts[id] }
  const items: Array<TabItem<RecordTabId>> = [
    own('overview'),
    own('notes'),
    own('interactions'),
    ...relations.map((r) => ({ id: r.id, label: r.label, count: r.count })),
    own('files'),
    own('history'),
  ]
  const pane = useFolderScroll(recordId, tab)
  const relation = relations.find((r) => r.id === tab)
  return (
    <Tabs
      label={label}
      pinned
      fold
      pane={pane}
      items={items}
      value={tab}
      onValueChange={onTabChange}
    >
      {relation ? relation.panel : panelOf(panels, tab)}
    </Tabs>
  )
}

/** A static tab's view; an id that names none shows Overview's. */
function panelOf(
  panels: Record<RecordTab, ReactNode>,
  tab: RecordTabId,
): ReactNode {
  switch (tab) {
    case 'notes':
    case 'interactions':
    case 'files':
    case 'history':
      return panels[tab]
    default:
      return panels.overview
  }
}

/**
 * The open tab and its setter. `?tab=` wins when it names a static tab or
 * one of `relations` (their ids); otherwise the record opens on Overview.
 * `go` writes the tab into the link, replacing the entry.
 */
export function useRecordTab(
  linked: RecordTabId | undefined,
  relations: ReadonlyArray<RecordTabId>,
  go: (tab: RecordTabId) => void,
): [RecordTabId, (tab: RecordTabId) => void] {
  return [openRecordTab(linked, relations), go]
}
