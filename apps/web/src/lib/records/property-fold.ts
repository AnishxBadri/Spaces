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
 * An empty row's resting words in the open fold: `Set ` and the name with
 * its first letter lowered, unless the first word is an acronym or carries
 * an inner capital (`Set ARR`, `Set LinkedIn`), which stays as written.
 */
export function setLabel(name: string): string {
  const first = name.split(/\s/, 1).at(0) ?? ''
  const kept = /\p{Lu}/u.test(first.slice(1))
  return `Set ${kept ? name : name.charAt(0).toLowerCase() + name.slice(1)}`
}
