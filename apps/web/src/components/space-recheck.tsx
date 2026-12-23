import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '#/components/ui/button'
import { recheckSpace, recheckSpaceStatus } from '#/lib/server-fns'
import type { RecheckOffer, RecheckStatus } from '#/lib/server-fns'
import { companiesWord } from '#/lib/spaces/recheck'

/**
 * The space's re-check, as its page offers it: the save toast, the `···`
 * item and the Criteria box all press the one `press`. Nothing runs until
 * one is pressed. The run is a worker job, polled while it runs; if the
 * person is still on the space when it ends, a toast says what it left in
 * Review and the page reloads.
 */
export function useRecheck(spaceId: string): {
  running: boolean
  press: () => Promise<void>
} {
  const router = useRouter()
  const navigate = useNavigate()
  const [running, setRunning] = useState(false)
  const pressed = useRef(false)

  const settle = useCallback(
    (status: RecheckStatus) => {
      if (status.state === 'running') {
        // Watched from here on, whoever pressed it: its end reloads the page.
        pressed.current = true
        setRunning(true)
        return
      }
      setRunning(false)
      if (!pressed.current) return
      pressed.current = false
      if (status.state === 'failed') toast.error(status.message)
      if (status.state === 'done') {
        const skipped =
          status.skipped === 0
            ? ''
            : ` · ${String(status.skipped)} sensitive skipped`
        toast(
          `Re-check done · ${String(status.proposed)} in Review${skipped}`,
          {
            action: {
              label: 'Open Review',
              onClick: () =>
                void navigate({ to: '/review', search: { space: spaceId } }),
            },
          },
        )
      }
      void router.invalidate()
    },
    [router, navigate, spaceId],
  )

  const refresh = useCallback(async () => {
    settle(await recheckSpaceStatus({ data: { spaceId } }))
  }, [spaceId, settle])

  useEffect(() => {
    void refresh().catch(() => undefined)
  }, [refresh])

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
      const result = await recheckSpace({ data: { spaceId } })
      if (result.status === 'queued') {
        toast(`Re-checking ${companiesWord(result.count)}`)
        return
      }
      pressed.current = result.status === 'already-running'
      setRunning(result.status === 'already-running')
      if (result.status === 'already-running')
        toast.message('Already re-checking this space')
      if (result.status === 'queue-unavailable')
        toast.error('The worker queue is unreachable; try again shortly')
      if (result.status === 'refused') toast.error(result.message)
    } catch (err) {
      pressed.current = false
      setRunning(false)
      toast.error(err instanceof Error ? err.message : 'Could not re-check')
    }
  }

  return { running, press }
}

/** The save's toast: the offer when anyone would be asked, else the plain one. */
export function criteriaSavedToast(count: number, press: () => void): void {
  if (count === 0) {
    toast('Criteria saved')
    return
  }
  toast(`Criteria changed · Re-check ${companiesWord(count)}`, {
    action: { label: 'Re-check', onClick: press },
  })
}

/**
 * Under the criteria line: the standing offer while anyone would be asked,
 * then a row per group of answers waiting in Review, drawn only when its
 * count is above zero.
 */
export function RecheckLines({
  spaceId,
  offer,
  running,
  onPress,
}: {
  spaceId: string
  offer: RecheckOffer
  running: boolean
  onPress: () => void
}) {
  const rows = [
    { label: 'May now belong', count: offer.groups.mayNowBelong },
    { label: 'May no longer belong', count: offer.groups.mayNoLongerBelong },
  ].filter((r) => r.count > 0)
  if (offer.count === 0 && rows.length === 0) return null
  return (
    <div className="flex flex-col gap-2 pt-2">
      {offer.count > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-rule px-3 py-2">
          <span className="text-ui text-graphite">Criteria changed</span>
          <Button
            size="xs"
            variant="outline"
            disabled={running}
            onClick={onPress}
          >
            {running
              ? `Re-checking ${companiesWord(offer.count)}…`
              : `Re-check ${companiesWord(offer.count)}`}
          </Button>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <ul className="flex flex-col">
          {rows.map((r) => (
            <li key={r.label} className="border-b border-rule">
              <Link
                to="/review"
                search={{ space: spaceId }}
                className="focus-ring flex h-8 items-center justify-between gap-2 text-ui hover:underline"
              >
                {r.label}
                <span className="tabular mono text-micro text-graphite">
                  {String(r.count)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
