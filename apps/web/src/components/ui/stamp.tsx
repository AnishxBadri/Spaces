import { Locked } from '#/components/icons'
import { formatDay } from '@spaces/core/format'
import { useClock } from '#/components/clock'

/**
 * The ink stamp: what the page is, the kind alone in mono caps on a plain
 * ink rectangle — `COMPANY`, `SPACE`. One per page, after the name on a
 * record's head; `RecordHeader` takes exactly one.
 * - `sensitive` appends a lock and `SENSITIVE`.
 * - `archived` is the outline: 1px ink on paper, `ARCHIVED` and the day.
 * - `tone: 'destructive'` prints it in crimson, for a thing that is off
 *   (`CANCELLED`).
 */
export type StampProps =
  | {
      /** The kind of thing — `Company`, an object's singular, `Space`. */
      kind: string
      state?: 'sensitive' | undefined
      tone?: 'ink' | 'destructive' | undefined
    }
  | {
      kind: string
      state: 'archived'
      /** ISO date or timestamp the thing was archived. */
      archivedOn: string
    }

/** A space's stamp: `SPACE`, outlined with the day once archived. */
export function spaceStamp(archivedOn: string | null = null): StampProps {
  return archivedOn === null
    ? { kind: 'Space' }
    : { kind: 'Space', state: 'archived', archivedOn }
}

export function Stamp(props: StampProps) {
  const { today } = useClock()
  if (props.state === 'archived') {
    return (
      <span data-stamp="archived" className="stamp stamp-outline">
        Archived
        <span className="normal-case">
          {formatDay(props.archivedOn, today)}
        </span>
      </span>
    )
  }
  return (
    <span
      data-stamp={props.state === 'sensitive' ? 'sensitive' : 'live'}
      className={
        props.tone === 'destructive' ? 'stamp stamp-destructive' : 'stamp'
      }
    >
      {props.kind}
      {props.state === 'sensitive' ? (
        <>
          <Locked aria-hidden className="size-4" />
          Sensitive
        </>
      ) : null}
    </span>
  )
}
