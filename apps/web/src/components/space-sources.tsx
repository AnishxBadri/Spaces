import { Link, useRouter } from '@tanstack/react-router'
import { ChevronRight, icon, Page } from '#/components/icons'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { LedgerFigure, LedgerRow, LedgerSection } from './ledger-section'
import { Button } from './ui/button'
import { MoreMenu } from './ui/more-menu'
import { FileNameLink, useOpenFile } from './files/file-window-nav'
import { useDeleteFile, useDeletingFiles } from './files/delete-file'
import { unfileWithUndo } from './files/unfile'
import { OpenSourceButton } from './document-source'
import { Twinkle } from './twinkle'
import { DOCUMENT_KIND_LABELS, formatBytes } from '@spaces/core/documents'
import { formatSince } from '@spaces/core/format'
import type {
  FiledSource,
  InheritedSource,
  SpaceSource,
} from '#/lib/documents/space-sources'
import { uploadDocument } from '#/lib/documents/upload'
import { documentFileUnder } from '#/lib/documents/file-under-writes'
import { droppedUrl } from '#/lib/documents/uri-list'
import { recordPath } from '#/lib/record-path'
import { filingKind } from '#/lib/documents/delete-confirm'
import type { DeletableFile } from '#/lib/documents/delete-confirm'
import { clipUrl, getDocumentDownloadUrl } from '#/lib/server-fns'
import { cn } from '#/lib/utils'

/**
 * Sources — the documents filed **into** a space. Drawn in the page's ledger
 * vocabulary (`LedgerSection` / `LedgerRow` / `LedgerFigure`), not as
 * `RecordFiles`, which is a Files tab with its own upload strip and tile.
 * - The upload path is the Files tab's `uploadDocument`, with
 *   `fileAgainst: {kind:'space'}`, so the edge is `entity_space` and never
 *   `link(tagged_in)`.
 */

/** In-flight uploads, shown above the filed rows. */
type Pending = {
  key: string
  name: string
  phase: 'hashing' | 'uploading' | 'filing'
  error?: string
}

const PHASE_LABELS: Record<Pending['phase'], string> = {
  hashing: 'Reading…',
  uploading: 'Uploading…',
  filing: 'Filing…',
}

export function SpaceSources({
  spaceId,
  spaceName,
  sources,
  inherited,
}: {
  spaceId: string
  spaceName: string
  sources: Array<FiledSource>
  /**
   * Documents reached through the companies tagged into this space.
   * They render in a closed disclosure under the filed rows and
   * are never counted anywhere else on the page.
   */
  inherited: Array<InheritedSource>
}) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [pending, setPending] = useState<Array<Pending>>([])
  const openFile = useOpenFile()
  // A file whose delete was just confirmed leaves at once.
  const deleting = useDeletingFiles()
  const shown = sources.filter((s) => !deleting.has(s.id))

  useExtractionPolling(sources, router)

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return
    for (const file of Array.from(files)) {
      const key = `${file.name}-${String(file.size)}-${String(pending.length)}-${String(Math.random())}`
      setPending((p) => [...p, { key, name: file.name, phase: 'hashing' }])
      const setPhase = (phase: Pending['phase']) =>
        setPending((p) => p.map((x) => (x.key === key ? { ...x, phase } : x)))
      try {
        await uploadDocument({
          file,
          // The one line that differs from the Files tab: a space is filed
          // *into*, through `entity_space`, so the target says `space` and
          // the writer picks the other edge table.
          fileAgainst: [{ kind: 'space', entityId: spaceId }],
          onPhase: setPhase,
        })
        setPending((p) => p.filter((x) => x.key !== key))
        void router.invalidate()
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Upload failed'
        setPending((p) =>
          p.map((x) => (x.key === key ? { ...x, error: message } : x)),
        )
        toast.error(`${file.name}: ${message}`)
      }
    }
  }

  /**
   * A link dragged onto the section. A space is filed *into*, so the target is the same `entity_space` one a file drop
   * uses; what differs is that there are no bytes, and the worker fetches the
   * page after the row exists.
   */
  async function handleLink(url: string) {
    try {
      await clipUrl({
        data: { url, fileAgainst: [{ kind: 'space', entityId: spaceId }] },
      })
      toast.success('Link saved · fetching the page')
      void router.invalidate()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not save this link',
      )
    }
  }

  const bytes = shown.reduce((n, s) => n + (s.sizeBytes ?? 0), 0)

  return (
    /* The whole section is the drop target — a space is filed *into*, so the
       gesture is "drop it here", not "find the upload button". */
    <div
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        // Read synchronously: `getData` answers the empty string once the
        // event has been dispatched, so a link read after an await is lost.
        const link = droppedUrl(e.dataTransfer)
        if (link !== null) {
          void handleLink(link)
          return
        }
        void handleFiles(e.dataTransfer.files)
      }}
      /* Drag feedback is the selection wash and nothing else: 1-bit, no
         layout shift, and no sentence in the mono count lane — that lane is
         the instrument measuring itself, not a line for a person to read. */
      className={cn(
        'flex flex-col transition-colors',
        dragging && 'bg-selected',
      )}
    >
      <LedgerSection
        label="Sources"
        count={
          shown.length === 0
            ? '0 sources'
            : `${shown.length} source${shown.length === 1 ? '' : 's'} · ${formatBytes(bytes)}`
        }
        link={
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="focus-ring flex items-center gap-1 text-primary hover:underline"
          >
            <icon.upload className="size-4" />
            upload
          </button>
        }
      >
        {pending.map((p) => (
          <LedgerRow key={p.key}>
            <span className="w-3.5 shrink-0 text-center">
              {p.error ? (
                <Page className="size-4 text-destructive" />
              ) : (
                <Twinkle />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate text-body text-graphite">
              {p.name}
            </span>
            <LedgerFigure tone={p.error ? 'bad' : 'muted'} wide>
              {p.error ?? PHASE_LABELS[p.phase]}
            </LedgerFigure>
          </LedgerRow>
        ))}

        {shown.map((s) => (
          <SourceRow
            key={s.id}
            source={s}
            spaceId={spaceId}
            spaceName={spaceName}
            onPreview={() => openFile(s.id)}
          />
        ))}

        {/* Empty is a row that says what belongs here, never an empty grid. */}
        {shown.length === 0 && pending.length === 0 ? (
          <LedgerRow last>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="focus-ring-inset -mx-(--inset) flex h-full min-w-0 flex-1 items-center gap-3 px-(--inset) text-left transition-colors hover:bg-bone"
            >
              <span className="w-3.5 shrink-0 text-center mono text-ui text-primary">
                +
              </span>
              <span className="min-w-0 flex-1 truncate text-body text-graphite">
                Drop a deck, a report or an article…
              </span>
            </button>
          </LedgerRow>
        ) : null}

        {/* The inherited lane: documents on the
            companies tagged in here. Closed on first render because it is a
            convenience and not a claim of filing — `<details>` with no
            `open`, so "closed" is the markup's state and not a hook's, and
            the first paint on the server is already the closed one. Nothing
            at all when the lane is empty: an empty disclosure is a promise
            of content that isn't there. */}
        {inherited.length > 0 ? (
          <li>
            <details className="group/inherited">
              <summary className="focus-ring flex h-ledger-row cursor-pointer list-none items-center gap-2 border-b border-rule px-(--inset) mono text-micro text-graphite transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-4 shrink-0 transition-transform group-open/inherited:rotate-90" />
                {inherited.length} from companies in this space
              </summary>
              <ol>
                {inherited.map((s) => (
                  /* One row per (document, company) edge, so the key is the
                     pair: the same deck can hang off two companies that are
                     both tagged in here. */
                  <InheritedRow
                    key={`${s.companyId}:${s.id}`}
                    source={s}
                    onPreview={() => openFile(s.id)}
                  />
                ))}
              </ol>
            </details>
          </li>
        ) : null}
      </LedgerSection>

      <input
        ref={inputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label={`Upload a source into ${spaceName}`}
        onChange={(e) => {
          void handleFiles(e.target.files)
          e.target.value = ''
        }}
      />
    </div>
  )
}

/** A source as the delete confirm reads it. */
function deletableSource(source: FiledSource): DeletableFile {
  return {
    id: source.id,
    filename: source.filename,
    mime: source.mime,
    externalUrl: source.externalUrl,
    sizeBytes: source.sizeBytes,
    sourceCapability: source.sourceCapability,
    sourcePath: source.sourcePath,
    inSyncedFolder: source.inSyncedFolder,
    versions: source.versions,
    filings: source.filedIn.map((e) => ({ name: e.name, kind: filingKind(e) })),
  }
}

/**
 * One source. Two lines inside the row, as "Filed here" is two lines: the
 * filename a person reads, then what the instrument knows about it — the
 * kind, then the snippet or whatever extraction has to say. The row ends on
 * the fixed mono lane every ledger row ends on, carrying the size.
 */
function SourceRow({
  source,
  spaceId,
  spaceName,
  onPreview,
}: {
  source: FiledSource
  spaceId: string
  spaceName: string
  onPreview: () => void
}) {
  const router = useRouter()
  const { deleteFile, deleteDialog } = useDeleteFile()

  async function download() {
    try {
      const { url } = await getDocumentDownloadUrl({ data: { id: source.id } })
      window.location.href = url
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download')
    }
  }

  return (
    <li
      data-row
      className="group flex items-center gap-3 border-b border-rule px-(--inset) py-2.5"
    >
      <Page className="size-4 shrink-0 text-graphite" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <FileNameLink
          id={source.id}
          onOpen={onPreview}
          title={`Open ${source.filename}`}
          className="focus-ring min-w-0 truncate text-left text-body font-medium hover:underline"
        >
          {source.filename}
        </FileNameLink>
        <SourceNote source={source} />
        <span className="truncate mono text-field text-graphite">
          {[source.uploadedByName, `${formatSince(source.sinceMs)} ago`]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`Preview ${source.filename}`}
          onClick={onPreview}
          className="text-graphite opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        >
          <icon.reveal />
        </Button>
        {/* Bytes or an address, never both. A clipped
            article has no blob, so Download could only reach
            `getDocumentDownloadUrl`'s throw; the row offers the page it
            was read from instead. */}
        {source.blobSha === null ? (
          source.url === null ? null : (
            <OpenSourceButton url={source.url} filename={source.filename} />
          )
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Download ${source.filename}`}
            onClick={download}
            className="text-graphite"
          >
            <icon.download />
          </Button>
        )}
        <MoreMenu
          variant="row"
          label={source.filename}
          items={[
            {
              label: `Unfile from ${spaceName}`,
              icon: <icon.unfile />,
              onSelect: () =>
                void unfileWithUndo({
                  source: documentFileUnder(source.id),
                  target: { kind: 'space', entityId: spaceId },
                  name: spaceName,
                  refresh: () => router.invalidate(),
                }),
            },
            {
              label: 'Delete…',
              icon: <icon.delete />,
              destructive: true,
              opens: true,
              onSelect: () => void deleteFile(deletableSource(source)),
            },
          ]}
        />
      </div>
      <LedgerFigure tone="muted">{formatBytes(source.sizeBytes)}</LedgerFigure>
      {deleteDialog}
    </li>
  )
}

/**
 * One inherited source. The same row as a direct source with two
 * differences, and both are the point:
 *
 * - it names the company it came in on, and that name is the link to the
 *   company's record — a row on this page that nobody filed here has to say
 *   where it came from;
 * - **there is no delete.** Deleting is a filing action and this document is
 *   not filed here; the control belongs on the company's Files tab, where
 *   the edge that put it on screen actually lives.
 */
function InheritedRow({
  source,
  onPreview,
}: {
  source: InheritedSource
  onPreview: () => void
}) {
  async function download() {
    try {
      const { url } = await getDocumentDownloadUrl({ data: { id: source.id } })
      window.location.href = url
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download')
    }
  }

  // One route table for the whole app. A company always has a page, so the
  // null arm is unreachable — and rendering the name unlinked rather than
  // `<Link to={undefined}>` is what keeps it unreachable *and* harmless.
  const href = recordPath({ kind: 'company', id: source.companyId })

  return (
    <li className="group flex items-center gap-3 border-b border-rule px-(--inset) py-2.5">
      <Page className="size-4 shrink-0 text-graphite" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <FileNameLink
          id={source.id}
          onOpen={onPreview}
          title={`Open ${source.filename}`}
          className="focus-ring min-w-0 truncate text-left text-body font-medium hover:underline"
        >
          {source.filename}
        </FileNameLink>
        <SourceNote source={source} />
        <span className="flex min-w-0 items-center gap-1 mono text-field text-graphite">
          {href ? (
            <Link
              to={href}
              className="focus-ring truncate text-primary hover:underline"
            >
              {source.companyName}
            </Link>
          ) : (
            <span className="truncate">{source.companyName}</span>
          )}
          <span aria-hidden>·</span>
          <span className="truncate">{formatSince(source.sinceMs)} ago</span>
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`Preview ${source.filename}`}
          onClick={onPreview}
          className="text-graphite opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        >
          <icon.reveal />
        </Button>
        {/* Bytes or an address, never both. A clipped
            article has no blob, so Download could only reach
            `getDocumentDownloadUrl`'s throw; the row offers the page it
            was read from instead. */}
        {source.blobSha === null ? (
          source.url === null ? null : (
            <OpenSourceButton url={source.url} filename={source.filename} />
          )
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Download ${source.filename}`}
            onClick={download}
            className="text-graphite"
          >
            <icon.download />
          </Button>
        )}
      </div>
      <LedgerFigure tone="muted">{formatBytes(source.sizeBytes)}</LedgerFigure>
    </li>
  )
}

/**
 * The instrument's line about the file: the kind always, then the snippet
 * once there is one — or, before there is, what extraction is doing.
 * "Extracting", "no text layer" and "extraction broke" are three different
 * facts and only the last is a problem.
 */
function SourceNote({ source }: { source: SpaceSource }) {
  const kind = DOCUMENT_KIND_LABELS[source.kind].toLowerCase()
  if (source.extractionStatus === 'pending') {
    // A clip has no bytes to extract — it has a page still to be fetched,
    // which is a different sentence about a different step.
    return (
      <p className="truncate mono text-field text-graphite">
        {kind} · {source.url === null ? 'extracting text…' : 'fetching…'}
      </p>
    )
  }
  if (source.extractionStatus === 'failed') {
    return (
      <p className="truncate mono text-field text-destructive">
        {kind} · text extraction failed — {source.extractionError}
      </p>
    )
  }
  if (source.extractionStatus === 'unsupported') {
    return (
      <p className="truncate mono text-field text-graphite">
        {kind} · {source.extractionError ?? 'no extractable text'}
      </p>
    )
  }
  return (
    <p className="truncate text-label text-graphite">
      <span className="mono text-field">{kind}</span>
      {source.snippet ? ` · ${source.snippet}` : ''}
    </p>
  )
}

/**
 * Extraction finishes on the worker, out of band, so nothing would otherwise
 * tell this page it happened. Poll while anything is pending, and stop —
 * `failed` is terminal, and an infinite poll on a broken worker is worse
 * than a stale row. Same shape, same ceiling as the Files tab's.
 */
function useExtractionPolling(
  sources: Array<SpaceSource>,
  router: ReturnType<typeof useRouter>,
) {
  const waiting = sources.some((s) => s.extractionStatus === 'pending')
  const [attempts, setAttempts] = useState(0)

  useEffect(() => {
    if (!waiting) {
      setAttempts(0)
      return
    }
    if (attempts >= 10) return
    const timer = setTimeout(() => {
      setAttempts((n) => n + 1)
      void router.invalidate()
    }, 2500)
    return () => clearTimeout(timer)
  }, [waiting, attempts, router])
}
