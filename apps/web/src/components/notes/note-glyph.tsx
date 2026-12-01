import { Meeting } from '../icons'
import { ProviderMark } from '../provider-mark'
import type { Brand } from '../provider-mark'
import type { NoteSheet } from '#/lib/notes/list-view'

/**
 * A note's row glyph: a 24 by 28 cut-corner sheet in ink, by kind. A note
 * is a ruled paper sheet, a memo the same sheet solid in ink with its rules
 * in paper, and a meeting's write-up a paper sheet holding the recorder's
 * logo, or the meeting's mark when a person wrote it up.
 * Ink is `currentColor`, so a row tints the sheet by its text.
 */
export function NoteGlyph({
  sheet,
  brand,
}: {
  sheet: NoteSheet
  /** A write-up's recorder; null when a person wrote it. */
  brand: Brand | null
}) {
  const memo = sheet === 'memo'
  return (
    <span
      aria-hidden
      data-note-sheet={sheet}
      className="relative flex h-7 w-6 shrink-0 text-foreground"
    >
      <svg viewBox="0 0 24 28" className="h-7 w-6">
        <path
          d="M0.5 0.5H17L23.5 7V27.5H0.5Z"
          fill={memo ? 'currentColor' : 'var(--paper)'}
          stroke="currentColor"
        />
        <path
          d={memo ? 'M17 1V7H23' : 'M17 0.5V7H23.5'}
          fill="none"
          stroke={memo ? 'var(--paper)' : 'currentColor'}
        />
        {sheet === 'write-up' ? null : (
          <path
            d="M5 13.5H19M5 17.5H19M5 21.5H13"
            fill="none"
            stroke={memo ? 'var(--paper)' : 'currentColor'}
          />
        )}
      </svg>
      {sheet !== 'write-up' ? null : brand === null ? (
        <Meeting className="absolute top-2.25 left-1 size-4 text-foreground" />
      ) : (
        <ProviderMark brand={brand} className="absolute top-2.25 left-1" />
      )}
    </span>
  )
}
