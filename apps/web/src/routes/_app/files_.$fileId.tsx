import { Link, createFileRoute } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { FileView } from '#/components/files/file-view'
import { ChevronLeft } from '#/components/icons'
import { ListPage } from '#/components/page-header'
import { RecordGone, RecordLoadFailed } from '#/components/record/record-parts'
import { Twinkle } from '#/components/twinkle'
import { loadFilePage } from '#/lib/documents/file-page'

/**
 * A file as a page, inside the app shell so the sidebar stays: a 36px bar
 * with `‹ Files` above the head the window carries, without the window's
 * close or `Open as a page`. Its rail's writes invalidate the router, which
 * reruns the loader.
 * - A fixed pane from `md`: the pages scroll in their own column, which is
 *   what lets the body draw only the pages near it and the pager follow.
 */
export const Route = createFileRoute('/_app/files_/$fileId')({
  loader: ({ params }) => loadFilePage(params.fileId),
  component: FilePage,
  // Every state stands under the page's own bar, so nothing moves when the
  // file, or the word that it is not there, lands under it.
  pendingComponent: () => (
    <ListPage>
      <FilesBar loading />
    </ListPage>
  ),
  notFoundComponent: () => (
    <FileState>
      <RecordGone kind="File" listTo="/files" listLabel="Open Files" />
    </FileState>
  ),
  errorComponent: ({ error }) => (
    <FileState>
      <RecordLoadFailed kind="File" error={error} />
    </FileState>
  ),
})

function FilePage() {
  const view = Route.useLoaderData()
  return (
    <ListPage>
      <FilesBar />
      <FileView view={view} startPage={1} container="page" />
    </ListPage>
  )
}

/** The page's 36px bar: `‹ Files`, and while the file loads, the twinkle. */
function FilesBar({ loading = false }: { loading?: boolean }) {
  return (
    <nav
      aria-label="Back to Files"
      className="flex h-9 shrink-0 items-center justify-between border-b border-rule bg-paper px-6"
    >
      <Link
        to="/files"
        className="focus-ring flex items-center gap-1.5 text-ui text-foreground hover:underline"
      >
        <ChevronLeft aria-hidden className="size-4 text-graphite" />
        Files
      </Link>
      {loading ? <Twinkle label="Loading the file" /> : null}
    </nav>
  )
}

/**
 * A state screen under the bar. Not the fixed pane: the screen's own
 * full-height column would then overflow the pane by the bar.
 */
function FileState({ children }: { children: ReactNode }) {
  return (
    <ListPage fixed={false}>
      <FilesBar />
      {children}
    </ListPage>
  )
}
