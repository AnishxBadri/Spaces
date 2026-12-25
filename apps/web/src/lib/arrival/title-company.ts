/**
 * Which company a meeting's title names, pure: the calendar lane looks up
 * candidates and this decides. On its own so the rule is provable without a
 * database.
 *
 * - A title names a company when it holds the company's name as whole words,
 *   ignoring case and punctuation: `Investment committee: Orbikraft`.
 * - A name shorter than `MIN_NAME_CHARS` never matches: `Ola` is a word in
 *   too many titles.
 * - When one match's name holds another's (`Acme` and `Acme Labs`), the
 *   longer wins. Two unrelated matches name neither, nor do two companies of
 *   one name: a wrong edge is worse than a missing one.
 */

/** The shortest name, in letters, digits and inner spaces, a title can name. */
export const MIN_NAME_CHARS = 4

/** The longest name, in words, a title is searched for. */
export const MAX_NAME_WORDS = 8

/** Titles are searched in their first words only; a title is a line. */
const MAX_TITLE_WORDS = 32

export type TitleCandidate = { id: string; name: string }

/** Lowercased words, one space apart: what "as whole words" compares. */
export const wordsOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

const holds = (haystack: string, needle: string): boolean =>
  ` ${haystack} `.includes(` ${needle} `)

/**
 * Every run of up to `MAX_NAME_WORDS` consecutive words in the title that a
 * name could equal: the lookup's keys. A run whose words are all shorter
 * than three letters is left out, since it has no trigram to find it by.
 */
export function titlePhrases(title: string): Array<string> {
  const words = wordsOf(title).split(' ').filter(Boolean)
  const first = words.slice(0, MAX_TITLE_WORDS)
  const phrases = new Set<string>()
  for (let start = 0; start < first.length; start++)
    for (
      let end = start + 1;
      end <= Math.min(first.length, start + MAX_NAME_WORDS);
      end++
    ) {
      const run = first.slice(start, end)
      const phrase = run.join(' ')
      if (phrase.length < MIN_NAME_CHARS) continue
      if (!run.some((w) => w.length >= 3)) continue
      phrases.add(phrase)
    }
  return [...phrases]
}

/** The one company the title names, or null. */
export function titleCompany(
  title: string | null,
  candidates: ReadonlyArray<TitleCandidate>,
): string | null {
  if (title === null) return null
  const text = wordsOf(title)
  const byId = new Map(candidates.map((c) => [c.id, wordsOf(c.name)]))
  const matched = [...byId]
    .map(([id, words]) => ({ id, words }))
    .filter((c) => c.words.length >= MIN_NAME_CHARS && holds(text, c.words))
  const kept = matched.filter(
    (c) =>
      !matched.some(
        (other) =>
          other.id !== c.id &&
          other.words.length > c.words.length &&
          holds(other.words, c.words),
      ),
  )
  return kept.length === 1 ? (kept.at(0)?.id ?? null) : null
}
