/**
 * The words of a task's delete confirm and the toast after it. Pure, so the
 * list can grow a row per thing a task leaves behind without touching the
 * confirm itself.
 */

/** A task as its delete reads it. */
export type DeletableTask = {
  readonly id: string
  readonly content: string
  readonly entities: ReadonlyArray<{
    readonly name: string
    readonly kind: string
  }>
  /** The write-up it was made from, when the reader may read it. */
  readonly writeUp?: { readonly title: string } | null | undefined
}

const KIND_WORDS: Readonly<Partial<Record<string, string>>> = {
  company: 'Company',
  person: 'Person',
  deal: 'Deal',
  space: 'Space',
  custom: 'Record',
}

/**
 * What the delete leaves: each record it is about, with its kind
 * (`Ohm Grid · Company`), then the write-up it was made from
 * (`Ohm Grid — first call · Write-up stays`).
 */
export function deleteTaskRows(
  task: DeletableTask,
): Array<{ name: string; meta: string }> {
  const records = task.entities.map((e) => ({
    name: e.name,
    meta: KIND_WORDS[e.kind] ?? 'Record',
  }))
  const writeUp = task.writeUp ?? null
  return writeUp === null
    ? records
    : [...records, { name: writeUp.title, meta: 'Write-up stays' }]
}

/** The longest run of a task's words a toast prints before it cuts. */
const TOAST_WORDS = 28

/**
 * `Deleted Second call with Ohm Grid…`: the words up to a word break near
 * `TOAST_WORDS` characters, a dangling dash or comma dropped.
 */
export function deletedToast(content: string): string {
  const words = content.trim()
  if (words.length <= TOAST_WORDS) return `Deleted ${words}`
  const cut = words.slice(0, TOAST_WORDS + 1)
  const atBreak = cut.lastIndexOf(' ')
  const head = (atBreak > 0 ? cut.slice(0, atBreak) : cut.slice(0, -1)).replace(
    /[\s,;:·—–-]+$/u,
    '',
  )
  return `Deleted ${head}…`
}
