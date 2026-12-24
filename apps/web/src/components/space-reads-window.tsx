import { useRouterState, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Band } from './ledger-section'
import { useClosePageModal, useOpenPageModal } from './page-modal'
import { Twinkle } from './twinkle'
import { Button } from './ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog'
import { pageModalOpen } from '#/lib/modal-search'
import { getSpaceReads } from '#/lib/server-fns'
import type { SpaceReads } from '#/lib/server-fns'

/** Opens what the AI reads over the space page. */
export function useOpenSpaceReads(): () => void {
  return useOpenPageModal('reads')
}

/** What the window has to show: the read once it lands, or why it has none. */
export type ReadsLoad =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'open'; reads: SpaceReads }

/**
 * What the AI reads at a space, over the space page from its address
 * (`?modal=reads`). It reads again whenever the router reloads, so a line
 * changed behind it shows.
 */
export function SpaceReadsWindow({
  spaceId,
  spaceName,
}: {
  spaceId: string
  spaceName: string
}) {
  const search = useSearch({ strict: false })
  const open = pageModalOpen(search, 'reads')
  const close = useClosePageModal()
  const loadedAt = useRouterState({ select: (s) => s.loadedAt })
  const [load, setLoad] = useState<ReadsLoad>({ state: 'loading' })
  useEffect(() => {
    if (!open) return
    let live = true
    getSpaceReads({ data: { spaceId } }).then(
      (reads) => {
        if (live) setLoad({ state: 'open', reads })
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
                      : 'Could not read what the AI reads',
                },
          )
      },
    )
    return () => {
      live = false
    }
  }, [open, spaceId, loadedAt])
  return (
    <ReadsWindow
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      name={spaceName}
      load={load}
    />
  )
}

type Source = SpaceReads['criteria'][number]['source']

/** Where a row comes from, in the words its lane prints. */
function laneOf(source: Source): string {
  switch (source.kind) {
    case 'here':
      return 'This space'
    case 'space':
      return source.name
    case 'me':
      return 'Only me'
    case 'fund':
      return 'The fund'
    case 'workspace':
      return 'Workspace'
  }
}

type Row = { key: string; text: ReactNode; lane: string }

/** The bands in the order the AI reads them, an empty one left out. */
function bandsOf(
  reads: SpaceReads,
): Array<{ label: string; rows: Array<Row> }> {
  const line = (l: SpaceReads['criteria'][number]): Row => ({
    key: l.id,
    text: l.text,
    lane: laneOf(l.source),
  })
  return [
    {
      label: 'Mandate',
      rows:
        reads.mandate === null
          ? []
          : [
              {
                key: 'mandate',
                text: [reads.mandate.head, reads.mandate.text]
                  .filter((t) => t !== '')
                  .join('\n'),
                lane: 'The fund',
              },
            ],
    },
    { label: 'Criteria', rows: reads.criteria.map(line) },
    { label: 'Memory', rows: reads.memory.map(line) },
    {
      label: 'Terms',
      rows: reads.terms.map((t) => ({
        key: t.id,
        text: (
          <>
            <span className="font-medium">{t.name}</span>
            {t.definition === '' ? null : `\n${t.definition}`}
          </>
        ),
        lane: laneOf(t.source),
      })),
    },
  ].filter((b) => b.rows.length > 0)
}

/**
 * The window, for reading: a band per kind of thing the AI reads, each row
 * its text whole on the left and where it comes from in a lane on the
 * right. The foot is `Done`; a row is changed where it lives.
 */
export function ReadsWindow({
  open,
  onOpenChange,
  name,
  load,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The space's name. */
  name: string
  load: ReadsLoad
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="l">
        <DialogHeader>
          <DialogTitle>What the AI reads</DialogTitle>
          <DialogDescription className="min-w-0 truncate">
            {name}
          </DialogDescription>
        </DialogHeader>
        {load.state === 'open' ? (
          <ReadsBands reads={load.reads} />
        ) : load.state === 'failed' ? (
          <p role="alert" className="text-ui text-destructive">
            {load.message}
          </p>
        ) : (
          <div className="flex items-center gap-3 text-ui text-graphite">
            <Twinkle size={14} />
            Loading…
          </div>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReadsBands({ reads }: { reads: SpaceReads }) {
  const bands = bandsOf(reads)
  if (bands.length === 0)
    return (
      <p className="text-ui text-graphite">
        Nothing is read here yet: no mandate, criteria, memory or terms.
      </p>
    )
  return (
    <div className="window-bleed -mt-4 min-h-0 flex-1 overflow-y-auto">
      {bands.map((band) => (
        <section key={band.label} aria-label={band.label}>
          <Band label={band.label} />
          <ol className="flex flex-col">
            {band.rows.map((row) => (
              <li
                key={row.key}
                data-reads-row
                className="flex items-baseline gap-4 border-b border-rule px-(--inset) py-2.5"
              >
                <p className="min-w-0 flex-1 text-body break-words whitespace-pre-wrap">
                  {row.text}
                </p>
                <span
                  data-reads-lane
                  title={row.lane}
                  className="w-36 shrink-0 truncate text-right text-label text-graphite"
                >
                  {row.lane}
                </span>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  )
}
