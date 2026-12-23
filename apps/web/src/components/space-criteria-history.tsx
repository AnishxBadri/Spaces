import { useRouter, useRouterState, useSearch } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { LineHistoryWindow } from './line-history-window'
import type { HistoryLoad } from './line-history-window'
import { pageModalOpen } from '#/lib/modal-search'
import { getSpaceCriteriaHistory } from '#/lib/server-fns'

/**
 * A space's criteria history, over the space page from its address
 * (`?modal=criteria-history`), so a reload reopens it.
 * - Opening pushes an entry, so Back closes it.
 * - The close steps back when this session pushed the window, and otherwise
 *   (a reload, a pasted link) drops the key where it stands.
 */

/** The history index of the entry the last opener pushed. */
let pushedAt: number | null = null

/** Opens the criteria history over the space page. */
export function useOpenCriteriaHistory(): () => void {
  const router = useRouter()
  return useCallback(() => {
    void router
      .navigate({
        to: '.',
        search: (prev) => ({ ...prev, modal: 'criteria-history' as const }),
        resetScroll: false,
      })
      .then(() => {
        pushedAt = router.state.location.state.__TSR_index
      })
  }, [router])
}

function useCloseCriteriaHistory(): () => void {
  const router = useRouter()
  return useCallback(() => {
    const here = router.state.location.state.__TSR_index
    if (pushedAt !== null && pushedAt === here) {
      pushedAt = null
      router.history.back()
      return
    }
    void router.navigate({
      to: '.',
      search: (prev) => ({ ...prev, modal: undefined }),
      replace: true,
      resetScroll: false,
    })
  }, [router])
}

/**
 * The window, open while the address asks for it. Read again whenever the
 * router reloads, so a criteria edit made behind it shows.
 */
export function SpaceCriteriaHistory({
  spaceId,
  spaceName,
}: {
  spaceId: string
  spaceName: string
}) {
  const search = useSearch({ strict: false })
  const open = pageModalOpen(search, 'criteria-history')
  const close = useCloseCriteriaHistory()
  const loadedAt = useRouterState({ select: (s) => s.loadedAt })
  const [load, setLoad] = useState<HistoryLoad>({ state: 'loading' })
  useEffect(() => {
    if (!open) return
    let live = true
    getSpaceCriteriaHistory({ data: { spaceId } }).then(
      (rows) => {
        if (live) setLoad({ state: 'open', rows })
      },
      (err: unknown) => {
        // A failed refresh keeps the rows on screen.
        if (live)
          setLoad((prev) =>
            prev.state === 'open'
              ? prev
              : {
                  state: 'failed',
                  message:
                    err instanceof Error
                      ? err.message
                      : 'Could not read the history',
                },
          )
      },
    )
    return () => {
      live = false
    }
  }, [open, spaceId, loadedAt])
  return (
    <LineHistoryWindow
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      title="Criteria"
      name={spaceName}
      gapLabel="No criteria"
      load={load}
    />
  )
}
