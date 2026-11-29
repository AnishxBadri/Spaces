import { useRouter } from '@tanstack/react-router'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { setTaskDone } from '#/lib/server-fns'

/**
 * Finishing a task from its row, the same on every list that shows one:
 * the box is pressed in (pine, the check, the words struck), then the row
 * fades out, then the write, then `Task done` with `Undo`. With reduced
 * motion the row leaves at once, without the press. Unchecking a done row
 * (`reopen`) fades it out and writes; it needs no toast, since ticking it
 * again undoes it.
 * - `reload` re-reads the caller's list. A row keeps its phase until that
 *   read lands, so it never flashes back between the write and the reload.
 *   A list the router reads (Today) passes none: the router's one read is
 *   then both the list's and the shell's.
 */

/** Where a row is in leaving: pressed in, then fading out. */
export type FinishPhase = 'pressed' | 'leaving'

/** Long enough to see the box go in and the words strike. */
const PRESS_MS = 180
/** The row's fade: the design contract's row exit. */
const EXIT_MS = 150

const reducedMotion = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function useFinishTask({
  reload,
}: {
  reload?: (() => Promise<unknown>) | undefined
}): {
  phaseOf: (id: string) => FinishPhase | undefined
  finish: (task: { readonly id: string }) => void
  reopen: (task: { readonly id: string }) => void
} {
  const router = useRouter()
  const [phases, setPhases] = useState<ReadonlyMap<string, FinishPhase>>(
    () => new Map(),
  )

  const setPhase = useCallback((id: string, phase: FinishPhase | null) => {
    setPhases((prev) => {
      const next = new Map(prev)
      if (phase === null) next.delete(id)
      else next.set(id, phase)
      return next
    })
  }, [])

  /** Writes, re-reads, then lets the row go: it is gone from the list by then. */
  const write = useCallback(
    async (id: string, done: boolean): Promise<boolean> => {
      try {
        await setTaskDone({ data: { id, done } })
      } catch {
        setPhase(id, null)
        toast.error(
          done ? 'Could not finish the task' : 'Could not reopen the task',
        )
        return false
      }
      if (reload === undefined) {
        await router.invalidate().catch(() => undefined)
        setPhase(id, null)
      } else {
        await reload().catch(() => undefined)
        setPhase(id, null)
        // The shell's `n due` reads through the router.
        void router.invalidate()
      }
      return true
    },
    [reload, router, setPhase],
  )

  const finish = useCallback(
    (task: { readonly id: string }) => {
      const press = reducedMotion() ? 0 : PRESS_MS
      const exit = reducedMotion() ? 0 : EXIT_MS
      setPhase(task.id, press === 0 ? 'leaving' : 'pressed')
      window.setTimeout(() => setPhase(task.id, 'leaving'), press)
      window.setTimeout(() => {
        void write(task.id, true).then((ok) => {
          if (!ok) return
          toast('Task done', {
            action: {
              label: 'Undo',
              onClick: () => void write(task.id, false),
            },
          })
        })
      }, press + exit)
    },
    [setPhase, write],
  )

  const reopen = useCallback(
    (task: { readonly id: string }) => {
      setPhase(task.id, 'leaving')
      window.setTimeout(
        () => void write(task.id, false),
        reducedMotion() ? 0 : EXIT_MS,
      )
    },
    [setPhase, write],
  )

  const phaseOf = useCallback((id: string) => phases.get(id), [phases])
  return { phaseOf, finish, reopen }
}
