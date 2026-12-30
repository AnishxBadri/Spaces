import { useRouter } from '@tanstack/react-router'
import { icon } from '#/components/icons'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  isLaneRouted,
  suggestSpaces,
  suggestSpacesStatus,
} from '#/lib/server-fns'
import type { SuggestSpacesStatus } from '#/lib/server-fns'

/**
 * "Suggest spaces" — the Spaces group's one AI verb, the last row of its
 * `+` popover. Pressing it enqueues one classify run for this record. On a
 * company the run is the filing chain, which files it where it fits and
 * toasts where; on any other record it proposes a `space_tag` suggestion
 * per space it places the record in, and those land in Review and in this
 * rail's Waiting group.
 *
 * **Absent while the classify lane is unrouted.** The gate is the lane
 * routed at either scope, not at this record's resolved sensitivity: a
 * record under a sensitive space on a cloud-routed lane still sees the
 * action, and pressing it is refused with a toast naming the space, which is
 * how a person learns why. The run is a worker job, polled while it runs;
 * when it settles the rail reloads, so its Waiting rows appear in place.
 * The hook lives with the group, not the popover, so the poll outlives a
 * closed popover.
 */
export function useSuggestSpaces(entityId: string): {
  routed: boolean
  running: boolean
  press: () => Promise<void>
} {
  const router = useRouter()
  const [routed, setRouted] = useState(false)
  const [running, setRunning] = useState(false)
  const pressed = useRef(false)

  useEffect(() => {
    const live = { current: true }
    void (async () => {
      try {
        const lane = await isLaneRouted({ data: { lane: 'classify' } })
        if (live.current) setRouted(lane.normal || lane.sensitive)
      } catch {
        // A gate that cannot tell is closed: no action rather than a toast.
        if (live.current) setRouted(false)
      }
    })()
    return () => {
      live.current = false
    }
  }, [entityId])

  const settle = useCallback(
    (status: SuggestSpacesStatus) => {
      if (status.state === 'running') {
        // Watched from here on, whoever pressed it: its end reloads the rail.
        pressed.current = true
        setRunning(true)
        return
      }
      setRunning(false)
      if (!pressed.current) return
      pressed.current = false
      if (status.state === 'failed') toast.error(status.message)
      if (status.state === 'placed') {
        if (status.placed) toast.success(status.message)
        else toast.message(status.message)
        void router.invalidate()
      }
      if (status.state === 'done') {
        if (status.proposed === 0)
          toast.message('No new space to suggest for this record')
        else
          toast.success(
            `${String(status.proposed)} space${status.proposed === 1 ? '' : 's'} suggested · waiting in Review`,
          )
        void router.invalidate()
      }
    },
    [router],
  )

  const refresh = useCallback(async () => {
    settle(await suggestSpacesStatus({ data: { entityId } }))
  }, [entityId, settle])

  useEffect(() => {
    if (!routed) return
    void refresh().catch(() => undefined)
  }, [routed, refresh])

  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => {
      void refresh().catch(() => undefined)
    }, 3000)
    return () => clearInterval(timer)
  }, [running, refresh])

  async function press() {
    pressed.current = true
    setRunning(true)
    try {
      const result = await suggestSpaces({ data: { entityId } })
      if (result.status === 'queued') return
      pressed.current = result.status === 'already-running'
      setRunning(result.status === 'already-running')
      if (result.status === 'already-running')
        toast.message('Already suggesting spaces')
      if (result.status === 'queue-unavailable')
        toast.error('The worker queue is unreachable; try again shortly')
      if (result.status === 'refused') toast.error(result.message)
    } catch (err) {
      pressed.current = false
      setRunning(false)
      toast.error(
        err instanceof Error ? err.message : 'Could not suggest spaces',
      )
    }
  }

  return { routed, running, press }
}

/** The popover's last row: `✦ Suggest spaces`, `Suggesting spaces…` while it runs. */
export function SuggestSpacesRow({
  running,
  onPress,
}: {
  running: boolean
  onPress: () => void
}) {
  return (
    <button
      type="button"
      disabled={running}
      onClick={onPress}
      title="Ask the classify lane which spaces this record belongs in"
      className="focus-ring-inset flex h-8 items-center gap-2 bg-bone px-3 text-left text-ui text-foreground hover:underline disabled:text-graphite"
    >
      <icon.enrich className="size-4" aria-hidden />
      {running ? 'Suggesting spaces…' : 'Suggest spaces'}
    </button>
  )
}
