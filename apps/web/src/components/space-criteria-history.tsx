import { PageHistoryWindow } from './page-history-window'
import { useOpenPageModal } from './page-modal'
import { getSpaceCriteriaHistory } from '#/lib/server-fns'

/** Opens the criteria history over the space page. */
export function useOpenCriteriaHistory(): () => void {
  return useOpenPageModal('criteria-history')
}

const readCriteriaHistory = (spaceId: string) =>
  getSpaceCriteriaHistory({ data: { spaceId } })

/**
 * A space's criteria history, over the space page from its address
 * (`?modal=criteria-history`).
 */
export function SpaceCriteriaHistory({
  spaceId,
  spaceName,
}: {
  spaceId: string
  spaceName: string
}) {
  return (
    <PageHistoryWindow
      modal="criteria-history"
      subjectId={spaceId}
      read={readCriteriaHistory}
      title="Criteria"
      name={spaceName}
      gapLabel="No criteria"
    />
  )
}
