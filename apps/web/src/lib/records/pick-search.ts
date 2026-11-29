import { likelyRecords, searchEntities } from '#/lib/server-fns'
import type { LikelyRecordsInput } from './likely-input'

/** Which records a picker offers: a core kind, one custom object's, or null for any. */
export type PickTarget =
  | { kind: NonNullable<LikelyRecordsInput['kind']> }
  | { objectId: string }
  | null

/**
 * A rail picker's `search`: an empty field lists the likely records
 * (`likelyRecords`), a typed term searches (`searchEntities`), and neither
 * answers the record itself or one of `linked`.
 */
export function pickSearch(
  recordId: string,
  target: PickTarget,
  linked: ReadonlyArray<string>,
) {
  return async (q: string) => {
    const term = q.trim()
    const on = new Set(linked)
    const rows = term
      ? await searchEntities({
          data:
            target === null
              ? { q: term }
              : 'kind' in target
                ? { q: term, kinds: [target.kind] }
                : { q: term, objectId: target.objectId },
        })
      : await likelyRecords({
          data: { recordId, linked: [...on], ...target },
        })
    return rows.filter((r) => r.id !== recordId && !on.has(r.id))
  }
}
