import { useEffect, useRef, useState } from 'react'

/** How long the search waits after the last key before it reads again. */
const SEARCH_QUIET_MS = 250

/**
 * A list's search field's typed text, held once for every field the
 * toolbar draws (a phone's and a desktop's): with one text each, the hidden
 * field answered the other's search with its own empty one.
 * - `q` is the search the list was read with; once typing pauses,
 *   `onSearch` gets the trimmed text.
 * - A search from outside (Back, a link) replaces the text only while the
 *   text still holds the search it replaces; typing ahead of a read wins.
 * - `settled` is whether the field holds what the list was read with, so a
 *   count of what it found is shown only then.
 */
export function useSearchText(
  q: string,
  onSearch: (q: string) => void,
): {
  readonly text: string
  readonly setText: (text: string) => void
  readonly settled: boolean
} {
  const [text, setText] = useState(q)
  const latest = useRef(onSearch)
  latest.current = onSearch
  const before = useRef(q)
  useEffect(() => {
    const was = before.current
    before.current = q
    setText((typed) => (typed.trim() === was ? q : typed))
  }, [q])
  useEffect(() => {
    if (text.trim() === q) return
    const timer = setTimeout(() => latest.current(text.trim()), SEARCH_QUIET_MS)
    return () => clearTimeout(timer)
  }, [text, q])
  return { text, setText, settled: text.trim() === q }
}
