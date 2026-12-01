/**
 * The Notes page's tray: the first band of the folder, always four leaves
 * when there are four notes to show. Pure and client-safe, so the page and
 * its test share one rule.
 */

/** How many leaves stand in one row of the tray. */
const TRAY_ROW = 4

export type NotesTray<T> = {
  /** `starred` when the reader has starred any note under the tab. */
  readonly band: 'starred' | 'recent'
  /** How many notes the reader has starred under the tab. */
  readonly starred: number
  /** The one row that always shows: four leaves, or every note when fewer. */
  readonly leaves: ReadonlyArray<T>
  /** The stars past the first row, behind `Show all`; empty when there are none. */
  readonly more: ReadonlyArray<T>
}

const newestFirst = (x: string, y: string) => (x < y ? 1 : x > y ? -1 : 0)

/**
 * What the tray holds, from the rows under the open tab:
 * - nothing starred: `Recent`, the four most recently edited notes;
 * - one to four starred: the stars lead, newest star first, and the most
 *   recently edited of the rest fill the slots left over;
 * - more than four: the four newest stars, the rest behind `Show all`.
 * Null when the tab holds no notes.
 */
export function notesTray<
  T extends { readonly updatedAt: string; readonly starredAt: string | null },
>(rows: ReadonlyArray<T>): NotesTray<T> | null {
  if (rows.length === 0) return null
  // Sorted copies: the rows keep the order the list asked for.
  const starred = rows
    .filter((r) => r.starredAt !== null)
    .sort((x, y) => newestFirst(x.starredAt ?? '', y.starredAt ?? ''))
  const recent = rows
    .filter((r) => r.starredAt === null)
    .sort((x, y) => newestFirst(x.updatedAt, y.updatedAt))
  const first = starred.slice(0, TRAY_ROW)
  return {
    band: starred.length === 0 ? 'recent' : 'starred',
    starred: starred.length,
    leaves: [...first, ...recent.slice(0, TRAY_ROW - first.length)],
    more: starred.slice(TRAY_ROW),
  }
}
