import { excerpt } from '@spaces/core/context/excerpt'

/** How much of a body an excerpt reads. */
const EXCERPT_CHARS = 160

/**
 * A backslash escape the note serializer writes (`blocksToMarkdown`), or a
 * code span. Leftmost wins, so an escaped backtick never opens a span.
 */
const ESCAPE_OR_CODE = /\\([\\`*_[\]#+\-|])|(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/g

const PUNCTUATION = /[!-/:-@[-`{-~]/g

/**
 * Literal punctuation is parked in the private-use area while the syntax
 * passes run, so no pass reads it as markup; `reveal` puts it back.
 */
const HIDE_BASE = 0xe000
const hide = (ch: string): string =>
  String.fromCharCode(HIDE_BASE + ch.charCodeAt(0))
const reveal = (s: string): string =>
  s.replace(/[\uE000-\uE07F]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - HIDE_BASE),
  )

/**
 * A note body as one line of its words, cut at `max`: heading hashes, list
 * bullets, quote marks, rules, emphasis, code fences, images and link
 * targets go; a link and a wiki-link mention read as their names; the
 * trailing `Mentions:` line is dropped. An escaped mark and a code span read
 * as typed. Emphasis follows the editor's parser (`parseInline`), so an
 * underscore or asterisk inside a word stays. A body with no words is `''`.
 */
export function notePreview(bodyMd: string, max: number): string {
  const plain = bodyMd
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(
      ESCAPE_OR_CODE,
      (
        _whole,
        escaped: string | undefined,
        _ticks,
        code: string | undefined,
      ) =>
        escaped !== undefined
          ? hide(escaped)
          : (code ?? '').replace(PUNCTUATION, hide),
    )
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, ' ')
    .replace(/(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]+?)(?<=\S)\*(?![*\w])/g, '$1')
    .replace(/(?<!\w)_(?=\S)([^_]+?)(?<=\S)_(?!\w)/g, '$1')
    .replace(/~~/g, '')
  // Revealed only after the cut: an escaped `[[` stays text, not a link.
  return reveal(excerpt(plain, { noteBody: true, max }))
}

/** A note's excerpt: `notePreview` at `EXCERPT_CHARS`, null for no words. */
export function noteExcerpt(bodyMd: string): string | null {
  const text = notePreview(bodyMd, EXCERPT_CHARS)
  return text === '' ? null : text
}
