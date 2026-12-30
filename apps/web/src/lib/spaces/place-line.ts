import type { PlacementOutcome } from '@spaces/core/writes/filings/check'

/**
 * The sentence a placement run reports: the job's summary, which the press
 * reads back and toasts. Pure, so the status reader needs no run module.
 */

const PLACED = 'Placed in '

/** `Placed in 2 spaces · Energy, Grid batteries`, or why there is no filing. */
export function placementLine(
  outcome: PlacementOutcome,
  names: ReadonlyArray<string>,
): string {
  if (names.length > 0)
    return `${PLACED}${String(names.length)} space${names.length === 1 ? '' : 's'} · ${names.join(', ')}`
  return outcome === 'no_material' ? 'Nothing to read yet' : 'Fits no space yet'
}

/** Whether a run's line says the company is placed: the only line toasted as a success. */
export const isPlacedLine = (line: string): boolean => line.startsWith(PLACED)
