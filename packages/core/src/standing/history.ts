/**
 * A criteria or definition history as a person reads it: each wording with
 * the days it stood, and a gap row for each stretch the address held
 * nothing. Pure; the lines come from `lineHistory`.
 */

/** A line as the history read hands it over, newest first. */
export type HistoryLine = {
  id: string
  text: string
  /** The author's name; null for a line no person wrote. */
  author: string | null
  /** Who ended it; null while live or when no person did. */
  endedBy: string | null
  createdAt: Date
  endedAt: Date | null
}

/** One row of the history window, its days as ISO instants. */
export type HistoryRow =
  | {
      kind: 'wording'
      id: string
      text: string
      author: string | null
      from: string
      /** Null while the wording is the live one. */
      to: string | null
    }
  | {
      kind: 'gap'
      /** Who cleared the wording that opened the gap. */
      author: string | null
      from: string
      to: string
    }

/**
 * The rows, newest first. A change ends one line at the instant the next
 * begins, so only a line that ended before its successor began (a clear,
 * then a new wording) leaves a gap between them. A clear with nothing after
 * it leaves no row: the gap is only ever between two wordings.
 */
export function historyRows(
  newestFirst: ReadonlyArray<HistoryLine>,
): Array<HistoryRow> {
  const rows: Array<HistoryRow> = []
  newestFirst.forEach((line, i) => {
    const newer = i === 0 ? undefined : newestFirst.at(i - 1)
    if (
      newer !== undefined &&
      line.endedAt !== null &&
      line.endedAt.getTime() < newer.createdAt.getTime()
    )
      rows.push({
        kind: 'gap',
        author: line.endedBy,
        from: line.endedAt.toISOString(),
        to: newer.createdAt.toISOString(),
      })
    rows.push({
      kind: 'wording',
      id: line.id,
      text: line.text,
      author: line.author,
      from: line.createdAt.toISOString(),
      to: line.endedAt === null ? null : line.endedAt.toISOString(),
    })
  })
  return rows
}
