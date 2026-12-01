import { Link, useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { KindIcon } from '#/components/kind-icon'
import type { KindOf } from '#/components/kind-icon'
import { FileUnderOffer } from '#/components/files/file-under'
import { FiledUnderBlock } from '#/components/files/filed-under-block'
import type { FiledUnderRow } from '#/components/files/filed-under-block'
import { Switch } from '#/components/ui/switch'
import type { FileUnderSource } from '#/lib/documents/file-under-writes'
import { noteFileUnder } from '#/lib/notes/file-under-writes'
import { NAMED_IN_THE_NOTE } from '#/lib/notes/named-band'
import type { NoteHeading } from '#/lib/notes/outline'
import { recordPath } from '#/lib/record-path'
import { setNoteVisibility } from '#/lib/server-fns'
import { cn } from '#/lib/utils'
import type { NoteData } from './note-head'
import { NoteOutline } from './note-outline'

/** A live space as `listSpaces` reads it: enough to name its parents. */
type SpaceChoice = {
  id: string
  name: string
  parentId: string | null
}

/** A rail record: what its name links to and what its icon reads. */
type RailRecord = KindOf & {
  id: string
  name: string
  objectSlug?: string | null
}

/** A section's head: mono caps, the count after it when there is one. */
function Head({
  children,
  ruled = false,
}: {
  children: ReactNode
  /** A list of plain rows hangs from a hairline under its head. */
  ruled?: boolean
}) {
  return (
    <h3
      className={cn(
        'flex items-baseline gap-1.5 label-caps text-graphite',
        ruled && 'border-b border-hairline pb-1.5',
      )}
    >
      {children}
    </h3>
  )
}

/**
 * What the note is filed under, as the file's rail draws it: records in the
 * order they were filed, then spaces, each a space under its parents. A
 * space the reader cannot see in the tree (an archived one) stands alone.
 */
export function noteFilings(
  note: Pick<NoteData, 'filedAgainst' | 'spaces'>,
  allSpaces: ReadonlyArray<SpaceChoice>,
): Array<FiledUnderRow> {
  const byId = new Map(allSpaces.map((s) => [s.id, s]))
  const parentsOf = (id: string): Array<string> => {
    const names: Array<string> = []
    const seen = new Set([id])
    let at = byId.get(id)?.parentId ?? null
    while (at !== null && !seen.has(at)) {
      seen.add(at)
      const up = byId.get(at)
      if (up === undefined) break
      names.unshift(up.name)
      at = up.parentId
    }
    return names
  }
  return [
    ...note.filedAgainst.map((r): FiledUnderRow => ({
      target: { kind: 'record', entityId: r.id },
      name: r.name,
      kind: r.kind,
      // Only a custom record wears its object's word and glyph.
      object:
        r.kind !== 'custom' || r.objectLabel === null || r.objectSlug === null
          ? null
          : {
              singular: r.objectLabel,
              icon: r.objectIcon,
              slug: r.objectSlug,
            },
      parents: [],
    })),
    ...note.spaces.map((s): FiledUnderRow => ({
      target: { kind: 'space', entityId: s.id },
      name: s.name,
      kind: 'space',
      object: null,
      parents: parentsOf(s.id),
    })),
  ]
}

/**
 * The record an unfiled note's text names, to offer filing it there: the
 * first row of the popover's `Named in the note`. Read again when what the
 * note mentions changes; nothing while the note is filed.
 */
function useNamedGuess(
  source: FileUnderSource,
  unfiled: boolean,
  mentions: string,
) {
  const [guess, setGuess] = useState<FiledUnderRow | null>(null)
  useEffect(() => {
    if (!unfiled) return
    let live = true
    source.read('').then(
      (options) => {
        if (!live) return
        const named = options.bands.find((b) => b.label === NAMED_IN_THE_NOTE)
        setGuess(named?.options.at(0) ?? null)
      },
      () => {
        if (live) setGuess(null)
      },
    )
    return () => {
      live = false
    }
  }, [source, unfiled, mentions])
  return unfiled ? guess : null
}

/**
 * `Filed under · n`: the Files block with its unfile and Undo and its
 * popover. An unfiled note that names a record offers `File under <record>
 * ↵` and `Other…` in place of `+ File under…`.
 */
function FiledUnder({
  note,
  allSpaces,
}: {
  note: NoteData
  allSpaces: ReadonlyArray<SpaceChoice>
}) {
  const source = useMemo(() => noteFileUnder(note.id), [note.id])
  const filings = noteFilings(note, allSpaces)
  const guess = useNamedGuess(
    source,
    filings.length === 0,
    note.mentions.map((m) => m.id).join(' '),
  )
  return (
    <section data-rail-section="filed-under" className="flex flex-col gap-2">
      <Head>{`Filed under · ${String(filings.length)}`}</Head>
      <FiledUnderBlock
        filings={filings}
        source={source}
        {...(guess === null
          ? {}
          : {
              add: (
                <div data-note-offer className="flex h-8 items-center gap-2">
                  <FileUnderOffer source={source} guess={guess} />
                </div>
              ),
            })}
      />
    </section>
  )
}

/** A rail row's name: its page when it has one, the preview for a document. */
function RowName({
  row,
  onPreview,
}: {
  row: RailRecord
  onPreview: (id: string) => void
}) {
  const cls =
    'focus-ring min-w-0 truncate text-ui text-foreground hover:underline'
  if (row.kind === 'document')
    return (
      <button
        type="button"
        className={cn(cls, 'text-left')}
        onClick={() => onPreview(row.id)}
      >
        {row.name}
      </button>
    )
  const href = recordPath(row)
  return href === null ? (
    <span className={cls}>{row.name}</span>
  ) : (
    <Link to={href} className={cls}>
      {row.name}
    </Link>
  )
}

/** A derived list (mentions out, mentions in): icon and name, no controls. */
function LinkList({
  name,
  label,
  rows,
  onPreview,
}: {
  name: string
  label: string
  rows: ReadonlyArray<RailRecord>
  onPreview: (id: string) => void
}) {
  if (rows.length === 0) return null
  return (
    <section data-rail-section={name} className="flex flex-col">
      <Head ruled>
        {label} <span className="tabular">{rows.length}</span>
      </Head>
      {rows.map((r) => (
        <div
          key={r.id}
          data-rail-value
          className="flex h-8 min-w-0 items-center gap-2 border-b border-rule"
        >
          <KindIcon of={r} />
          <RowName row={r} onPreview={onPreview} />
        </div>
      ))}
    </section>
  )
}

/**
 * Who may read the note, `Workspace` or `Only you`: the author holds the
 * switch beside the word, any other reader sees the word alone. The rail's
 * `Visible to` row and the window's both draw it.
 */
export function VisibilitySwitch({
  note,
}: {
  note: Pick<NoteData, 'id' | 'isPrivate' | 'isMine'>
}) {
  const router = useRouter()
  const [isPrivate, setIsPrivate] = useState(note.isPrivate)
  const [pending, setPending] = useState(false)
  const words = isPrivate ? 'Only you' : 'Workspace'

  async function toggle(shared: boolean) {
    setPending(true)
    try {
      await setNoteVisibility({
        data: { id: note.id, visibility: shared ? 'shared' : 'private' },
      })
      setIsPrivate(!shared)
      // What lists the note behind reads the loader's copy.
      await router.invalidate()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not change that')
    } finally {
      setPending(false)
    }
  }

  return note.isMine ? (
    <Switch
      checked={!isPrivate}
      disabled={pending}
      title="Private notes are read by you alone"
      onCheckedChange={(shared) => void toggle(shared)}
      className="text-ui text-foreground"
    >
      {words}
    </Switch>
  ) : (
    <span className="text-ui text-foreground">{words}</span>
  )
}

/** The rail's last row: `Visible to` and the switch. */
function Visibility({ note }: { note: NoteData }) {
  return (
    <section
      data-rail-section="visibility"
      className="flex h-8 shrink-0 items-center justify-between gap-2 border-t border-hairline"
    >
      <h3 className="text-label text-graphite">Visible to</h3>
      <div data-rail-value className="flex min-w-0 items-center">
        <VisibilitySwitch note={note} />
      </div>
    </section>
  )
}

/**
 * The note's rail beside the sheet, on the bone ground and unboxed:
 * `Filed under` as on a file, the `Outline` of its headings, what it
 * mentions and what mentions it, and who may read it. When it was written
 * and edited is the letterhead's byline.
 * - Pinned under the bar and the gutter, scrolling on its own only when it
 *   is taller than the window. Below `md` it stacks under the sheet.
 */
export function NoteRail({
  note,
  allSpaces,
  headings,
  onPreview,
}: {
  note: NoteData
  allSpaces: ReadonlyArray<SpaceChoice>
  /** The note's headings, live from the editor. */
  headings: ReadonlyArray<NoteHeading>
  onPreview: (id: string) => void
}) {
  return (
    <aside
      aria-label="Details"
      data-note-rail
      className="flex w-full shrink-0 flex-col gap-6 pt-1 pr-3 pb-3 pl-3.5 md:sticky md:top-15 md:max-h-[calc(100dvh-4.5rem)] md:w-74 md:self-start md:overflow-y-auto"
    >
      <FiledUnder note={note} allSpaces={allSpaces} />
      <NoteOutline headings={headings} />
      <LinkList
        name="mentions"
        label="Mentions"
        rows={note.mentions}
        onPreview={onPreview}
      />
      <LinkList
        name="mentioned-in"
        label="Mentioned in"
        rows={note.backlinks.map((b) => ({ ...b, id: b.fromId }))}
        onPreview={onPreview}
      />
      <Visibility note={note} />
    </aside>
  )
}
