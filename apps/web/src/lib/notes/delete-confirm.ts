import type { NoteLeave } from './delete'

/**
 * What the note's delete confirm says: the title, how many records and
 * spaces it leaves, each with its part in the note, and the foot. Pure, so
 * the row's menu and the page's say the same words.
 */

export type DeleteNoteWords = {
  readonly name: string
  /** `It leaves two records`; null when it is filed nowhere and names no one. */
  readonly facts: string | null
  readonly rows: Array<{ name: string; meta: string }>
  readonly note: string
}

const NUMBERS = [
  'no',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
]

/** `two records`, `one space`, `12 records`. */
function counted(n: number, one: string, many: string): string {
  return `${NUMBERS[n] ?? String(n)} ${n === 1 ? one : many}`
}

const ROLE_WORDS: Readonly<Record<NoteLeave['role'], string>> = {
  filed: 'Filed under',
  mentioned: 'Mentioned',
}

export function deleteNoteWords(note: {
  readonly title: string
  readonly leaves: ReadonlyArray<NoteLeave>
}): DeleteNoteWords {
  const spaces = note.leaves.filter((l) => l.kind === 'space').length
  const records = note.leaves.length - spaces
  const parts = [
    ...(records > 0 ? [counted(records, 'record', 'records')] : []),
    ...(spaces > 0 ? [counted(spaces, 'space', 'spaces')] : []),
  ]
  return {
    name: note.title === '' ? 'Untitled' : note.title,
    facts: parts.length === 0 ? null : `It leaves ${parts.join(' and ')}`,
    rows: note.leaves.map((l) => ({ name: l.name, meta: ROLE_WORDS[l.role] })),
    note: "Can't be undone",
  }
}
