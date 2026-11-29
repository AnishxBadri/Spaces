import { excerpt } from '@spaces/core/context/excerpt'

/** How much of a body an excerpt reads. */
const EXCERPT_CHARS = 160

/**
 * A note body as one line of its words, cut at `max`: heading hashes, list
 * bullets, quote marks, rules, emphasis, code fences, images and link
 * targets go; a link and a wiki-link mention read as their names; the
 * trailing `Mentions:` line is dropped. A body with no words is `''`.
 */
export function notePreview(bodyMd: string, max: number): string {
  const plain = bodyMd
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, ' ')
    .replace(/(\*\*|__|\*|_|~~|`)/g, '')
  return excerpt(plain, { noteBody: true, max })
}

/** A note's excerpt: `notePreview` at `EXCERPT_CHARS`, null for no words. */
export function noteExcerpt(bodyMd: string): string | null {
  const text = notePreview(bodyMd, EXCERPT_CHARS)
  return text === '' ? null : text
}
