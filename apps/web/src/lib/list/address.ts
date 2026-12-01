/**
 * A list's filters as its address spells them: one comma list per facet.
 * Client-safe; every list page reads and writes its address through these.
 */

/** The tokens of a comma list that are one of `allowed`, each once, in `allowed`'s order. */
export function tokens<T extends string>(
  list: string | undefined,
  allowed: ReadonlyArray<T>,
): Array<T> {
  const have = new Set((list ?? '').split(','))
  return allowed.filter((t) => have.has(t))
}

/** `values` with `value` added, or taken out when it is there. */
export function toggled<T extends string>(
  values: ReadonlyArray<T>,
  value: T,
  order: ReadonlyArray<T>,
): Array<T> {
  const next = new Set(values)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return order.filter((v) => next.has(v))
}
