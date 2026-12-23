import { useRouter } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { formatDay } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { setSpaceCriteria } from '#/lib/server-fns'
import type { RecheckOffer } from '#/lib/server-fns'
import { cn } from '#/lib/utils'
import { useOpenCriteriaHistory } from './space-criteria-history'
import { RecheckLines, criteriaSavedToast } from './space-recheck'

/** The longest criteria the server keeps: a few sentences, not a memo. */
const CRITERIA_MAX = 1000

/**
 * What belongs in a space, edited in place: the paragraph becomes its own
 * field, as the title does on rename. ↵ or leaving the field saves, ⇧↵
 * breaks a line, esc keeps what was there.
 * - Blank saves as cleared; the prompt shown in its place is never stored.
 * - Under the text: the day it was written, which opens its history, then
 *   the re-check offer and the answers it left (`RecheckLines`). A save that
 *   changes the text toasts the offer.
 */
export function SpaceCriteria({
  spaceId,
  criteria,
  offer,
  running,
  onRecheck,
}: {
  spaceId: string
  criteria: string | null
  offer: RecheckOffer
  running: boolean
  onRecheck: () => void
}) {
  const router = useRouter()
  const { today } = useClock()
  const openHistory = useOpenCriteriaHistory()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(criteria ?? '')
  // ↵ and the blur that follows must not save twice.
  const settled = useRef(false)

  function open() {
    settled.current = false
    setDraft(criteria ?? '')
    setEditing(true)
  }

  async function save() {
    if (settled.current) return
    settled.current = true
    const next = draft.trim()
    if (next === (criteria ?? '')) return setEditing(false)
    try {
      const saved = await setSpaceCriteria({
        data: { id: spaceId, criteria: next },
      })
      if (saved.changed) criteriaSavedToast(saved.recheck, onRecheck)
      void router.invalidate()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not save the criteria',
      )
    } finally {
      setEditing(false)
    }
  }

  return (
    <section aria-label="Criteria" className="flex flex-col">
      <div className="flex h-7 items-center">
        <h2 className="min-w-0 truncate text-ui text-graphite">Criteria</h2>
      </div>
      {editing ? (
        <textarea
          autoFocus
          rows={3}
          value={draft}
          aria-label="Criteria"
          maxLength={CRITERIA_MAX}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void save()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void save()
            }
            if (e.key === 'Escape') {
              settled.current = true
              setEditing(false)
            }
          }}
          className="text-prose focus-ring w-full min-w-0 resize-none border-b border-rule bg-transparent font-serif leading-6.75 outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={open}
          className={cn(
            'focus-ring -mx-1 max-w-160 px-1 text-left transition-colors hover:bg-bone-deep',
            criteria === null
              ? 'text-ui text-graphite'
              : 'text-prose font-serif leading-6.75 whitespace-pre-wrap',
          )}
        >
          {criteria ?? 'What belongs here, in a sentence or three…'}
        </button>
      )}
      {criteria !== null && offer.lineSince !== null && !editing ? (
        <button
          type="button"
          onClick={openHistory}
          aria-label={`Criteria history, written ${formatDay(offer.lineSince, today)}`}
          className="focus-ring self-start mono text-micro text-graphite underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
        >
          {formatDay(offer.lineSince, today)}
        </button>
      ) : null}
      <RecheckLines
        spaceId={spaceId}
        offer={offer}
        running={running}
        onPress={onRecheck}
      />
    </section>
  )
}
