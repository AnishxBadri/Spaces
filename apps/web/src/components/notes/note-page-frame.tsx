import type { ReactNode } from 'react'

/**
 * The note page around its sheet: the bar across the top, then the bone
 * ground with the record body's 12px gutter, the sheet filling the column
 * and the rail beside it (stacked under it below `md`).
 * - The page scrolls as one page: the bar pins, the sheet runs on, and the
 *   rail pins under the bar on its own.
 */
export function NotePageFrame({
  bar,
  sheet,
  rail,
}: {
  bar: ReactNode
  sheet: ReactNode
  rail: ReactNode
}) {
  return (
    <div className="flex min-h-full flex-col">
      {bar}
      <div
        data-note-ground
        className="flex min-h-0 flex-1 flex-col gap-3 bg-bone p-3 md:flex-row"
      >
        {sheet}
        {rail}
      </div>
    </div>
  )
}
