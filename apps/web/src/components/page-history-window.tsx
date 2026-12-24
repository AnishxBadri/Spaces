import { useRouterState, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { LineHistoryWindow } from './line-history-window'
import { useClosePageModal } from './page-modal'
import type { HistoryLoad } from './line-history-window'
import { pageModalOpen } from '#/lib/modal-search'
import type { PageModal } from '#/lib/modal-search'
import type { HistoryRow } from '@spaces/core/standing/history'

/**
 * A history window over the page it belongs to, opened from the page's
 * address (`?modal=<key>`), so a reload reopens it and Back closes it.
 */

/**
 * The window, open while the address asks for it. `read` runs again
 * whenever the router reloads or `subjectId` changes, so an edit made
 * behind it shows.
 */
export function PageHistoryWindow({
  modal,
  subjectId,
  read,
  title,
  name,
  gapLabel,
}: {
  modal: PageModal
  /** Whose rows `read` fetches: a new subject reads again. */
  subjectId: string
  /** Hand a stable function, or every render reads again. */
  read: (subjectId: string) => Promise<Array<HistoryRow>>
  title: string
  name: string
  gapLabel: string
}) {
  const search = useSearch({ strict: false })
  const open = pageModalOpen(search, modal)
  const close = useClosePageModal()
  const loadedAt = useRouterState({ select: (s) => s.loadedAt })
  const [load, setLoad] = useState<HistoryLoad>({ state: 'loading' })
  useEffect(() => {
    if (!open) return
    let live = true
    read(subjectId).then(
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
  }, [open, read, subjectId, loadedAt])
  return (
    <LineHistoryWindow
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      title={title}
      name={name}
      gapLabel={gapLabel}
      load={load}
    />
  )
}
