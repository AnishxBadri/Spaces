import { useRouter } from '@tanstack/react-router'
import { useCallback } from 'react'
import type { PageModal } from '#/lib/modal-search'

/**
 * A window over the page it belongs to, opened from the page's address
 * (`?modal=<key>`), so a reload reopens it.
 * - Opening pushes an entry, so Back closes it.
 * - The close steps back when this session pushed the window, and otherwise
 *   (a reload, a pasted link) drops the key where it stands.
 */

/** The history index of the entry the last opener pushed. */
let pushedAt: number | null = null

/** Opens one of the page's own windows. */
export function useOpenPageModal(modal: PageModal): () => void {
  const router = useRouter()
  return useCallback(() => {
    void router
      .navigate({
        to: '.',
        search: (prev) => ({ ...prev, modal }),
        resetScroll: false,
      })
      .then(() => {
        pushedAt = router.state.location.state.__TSR_index
      })
  }, [router, modal])
}

/** Closes the page's open window. */
export function useClosePageModal(): () => void {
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
