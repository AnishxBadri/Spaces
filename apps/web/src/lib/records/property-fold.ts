/**
 * Which attribute values the details column folds away: nothing
 * stored, a blank string, or an empty list. `false` and `0` are values.
 */
export function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * An empty row's resting words in the open fold: `Set ` and the name as the
 * attribute has it, since no rule can tell a proper noun (`Twitter`) from a
 * common one.
 */
export function setLabel(name: string): string {
  return `Set ${name}`
}
