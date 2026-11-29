import type { ReactNode } from 'react'
import { WhoseControl } from '#/components/list/whose-control'
import { FolderGround } from '#/components/page-header'
import { Tabs } from '#/components/ui/tabs'
import type { Whose } from '#/lib/list/whose'
import type { TasksTab } from '#/lib/tasks/bands'

/**
 * The Tasks page's folder bar: `Open n` and `Done` (no count: a log has no
 * total worth printing), then after a divider `Mine · Everyone`, then the
 * bar's end, which holds whatever `trail` is handed (Filter, the arrange
 * menu, the search). Holds no state: the tab and the choice are the page's.
 * - With `whose` null the workspace has one member and there is no control.
 */
export function TasksTabBar({
  tab,
  openCount,
  onTabChange,
  whose,
  onWhoseChange,
  trail,
}: {
  tab: TasksTab
  /** What `Open` counts under the control; absent until the first read lands. */
  openCount: number | null
  onTabChange: (tab: TasksTab) => void
  whose: Whose | null
  onWhoseChange: (whose: Whose) => void
  /** The bar's end, flush with the folder's right edge. */
  trail?: ReactNode
}) {
  return (
    <FolderGround>
      <Tabs
        label="Tasks"
        value={tab}
        onValueChange={onTabChange}
        flush
        items={[
          {
            id: 'open',
            label: 'Open',
            ...(openCount === null ? {} : { count: openCount }),
          },
          { id: 'done', label: 'Done' },
        ]}
        trail={
          <>
            <WhoseControl
              label="Whose tasks"
              whose={whose}
              onChange={onWhoseChange}
            />
            <span className="flex-1" />
            {/* The tools need a desk's width: on a phone the bar is the tabs
                and the control, and would otherwise push the page sideways. */}
            <span className="hidden md:contents">{trail}</span>
          </>
        }
      />
    </FolderGround>
  )
}
