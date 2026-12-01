import { toast } from 'sonner'
import type {
  FileUnderSource,
  FilingTarget,
} from '#/lib/documents/file-under-writes'

/**
 * `Unfile from <name>`, wherever it is offered: no dialog, the filing goes,
 * and the toast's Undo files it again through the same write as any filing
 * (the popover's tick), so a Gmail-held file keeps its copy and a note's
 * filing comes back as the same row with the same History. Unfiling the
 * last filing leaves the thing Unfiled; it never deletes it. False when the
 * unfile was refused, which is toasted here.
 */
export async function unfileWithUndo(input: {
  /** What is unfiled: a file's `documentFileUnder`, a note's `noteFileUnder`. */
  source: FileUnderSource
  target: FilingTarget
  /** The record or space, as the toast names it. */
  name: string
  /** Reads the lists again: the router's invalidate. */
  refresh: () => Promise<void>
}): Promise<boolean> {
  const { source, target, name, refresh } = input
  try {
    await source.write(target, false)
    await refresh()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Could not unfile it')
    return false
  }
  toast(`Unfiled from ${name}`, {
    action: {
      label: 'Undo',
      onClick: () =>
        void source
          .write(target, true)
          .then(refresh)
          .catch((err: unknown) => {
            toast.error(
              err instanceof Error ? err.message : 'Could not file it',
              { sticky: true },
            )
          }),
    },
  })
  return true
}
