import {
  fileDocument,
  getFileUnderOptions,
  unfileDocument,
} from '#/lib/server-fns'
import type { FileUnderBand } from './file-under'

/** A record or a space a file or a note is filed under. */
export type FilingTarget = { kind: 'record' | 'space'; entityId: string }

/** The popover's read: the ids it is filed under, and the bands to offer. */
export type FileUnderOptions = {
  readonly filed: ReadonlyArray<string>
  readonly bands: ReadonlyArray<FileUnderBand>
}

/**
 * What the `File under…` popover files: a file or a note. `id` names it,
 * so a new one reads afresh; `read` answers the options for what is typed,
 * and `write` files it under one target (checked) or unfiles it.
 */
export type FileUnderSource = {
  readonly id: string
  readonly read: (q: string) => Promise<FileUnderOptions>
  readonly write: (target: FilingTarget, checked: boolean) => Promise<void>
}

/** A file in the `File under…` popover. */
export function documentFileUnder(documentId: string): FileUnderSource {
  return {
    id: documentId,
    read: (q) => getFileUnderOptions({ data: { documentId, q } }),
    write: async (target, checked) => {
      await setFiled(documentId, target, checked, [])
    },
  }
}

/**
 * One tick in the `File under…` popover: checked files the file under the
 * target, unchecked unfiles it, through the same server fns as every other
 * filing (an email attachment filed by hand keeps its copy). Unfiling the
 * last filing leaves the file Unfiled; it never deletes it. Answers the ids
 * the file is filed under afterwards, as the popover's ticks read them.
 */
export async function setFiled(
  documentId: string,
  target: FilingTarget,
  checked: boolean,
  filed: ReadonlyArray<string>,
): Promise<Array<string>> {
  if (checked) {
    await fileDocument({ data: { documentId, target } })
    return filed.includes(target.entityId)
      ? [...filed]
      : [...filed, target.entityId]
  }
  await unfileDocument({ data: { documentId, target } })
  return filed.filter((id) => id !== target.entityId)
}
