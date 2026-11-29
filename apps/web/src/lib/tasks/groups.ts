/**
 * The Tasks list grouped by something other than its days: by the record a
 * task is about, or by whom it is assigned to. Pure; the rows keep the
 * read's order inside a group, so the sort still holds there.
 */

/** One group: a key unique in the list, its name, its mark's kind, its rows. */
export type TaskGroupBand<T> = {
  readonly key: string
  readonly label: string
  /** The record's kind, for its icon; null for `No record` and a member. */
  readonly kind: string | null
  readonly rows: Array<T>
}

type Linked = {
  readonly entities: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly kind: string
  }>
}

/**
 * A band per record, ordered by the first row that names it, then `No
 * record` last. A task about two records is in both bands: it is about
 * each of them.
 */
export function recordGroups<T extends Linked>(
  rows: ReadonlyArray<T>,
): Array<TaskGroupBand<T>> {
  const bands = new Map<string, TaskGroupBand<T>>()
  const none: Array<T> = []
  for (const t of rows) {
    if (t.entities.length === 0) none.push(t)
    for (const e of t.entities) {
      const band = bands.get(e.id)
      if (band !== undefined) band.rows.push(t)
      else
        bands.set(e.id, {
          key: e.id,
          label: e.name,
          kind: e.kind,
          rows: [t],
        })
    }
  }
  return [
    ...bands.values(),
    ...(none.length === 0
      ? []
      : [{ key: 'none', label: 'No record', kind: null, rows: none }]),
  ]
}

/** A band per assignee: the reader's own first, then the rest by name. */
export function assigneeGroups<
  T extends { readonly assigneeId: string; readonly assigneeName: string },
>(rows: ReadonlyArray<T>, readerId: string): Array<TaskGroupBand<T>> {
  const bands = new Map<string, TaskGroupBand<T>>()
  for (const t of rows) {
    const band = bands.get(t.assigneeId)
    if (band !== undefined) band.rows.push(t)
    else
      bands.set(t.assigneeId, {
        key: t.assigneeId,
        label: t.assigneeName,
        kind: null,
        rows: [t],
      })
  }
  return [...bands.values()].sort((a, b) =>
    a.key === readerId
      ? -1
      : b.key === readerId
        ? 1
        : a.label.localeCompare(b.label),
  )
}
