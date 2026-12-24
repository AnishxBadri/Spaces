import { formatDay } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { Card } from '#/components/page-header'
import { PageHistoryWindow } from '#/components/page-history-window'
import { useOpenPageModal } from '#/components/page-modal'
import { getTermDefinitionHistory } from '#/lib/server-fns'

const readDefinitionHistory = (termId: string) =>
  getTermDefinitionHistory({ data: { termId } })

/**
 * The term page's lead: the definition in serif, because someone wrote it,
 * and under it the day the live one was written, which opens every earlier
 * wording (`?modal=definition-history`). No definition, no day.
 */
export function TermDefinition({
  termId,
  name,
  definitionMd,
  definitionSince,
}: {
  termId: string
  name: string
  definitionMd: string
  definitionSince: string | null
}) {
  const { today } = useClock()
  const openHistory = useOpenPageModal('definition-history')
  return (
    <Card label="Definition" className="px-(--inset) py-4">
      <p className="max-w-160 font-serif text-title">
        {definitionMd || (
          <span className="text-graphite">No definition yet.</span>
        )}
      </p>
      {definitionMd && definitionSince !== null ? (
        <button
          type="button"
          onClick={openHistory}
          aria-label={`Definition history, written ${formatDay(definitionSince, today)}`}
          className="focus-ring self-start mono text-micro text-graphite underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
        >
          {formatDay(definitionSince, today)}
        </button>
      ) : null}
      <PageHistoryWindow
        modal="definition-history"
        subjectId={termId}
        read={readDefinitionHistory}
        title="Definition"
        name={name}
        gapLabel="No definition"
      />
    </Card>
  )
}
