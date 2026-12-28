/**
 * Document policy shared by the server functions, the blob route, and the
 * UI. One definition each — a kind list that disagrees between the create
 * form and the validator is how "other" quietly becomes the only kind.
 */

/**
 * 250MB. Decks and data rooms get large; this is a guard against a runaway
 * upload filling the operator's disk, not a product opinion.
 */
export const MAX_UPLOAD_BYTES = 250 * 1024 * 1024

/**
 * 2MB of page text: the cap on one `POST /api/v1/capture`. A
 * capture is the visible text of one page posted as JSON through Node, never
 * a presigned PUT, so it is held to a limit a page could plausibly reach —
 * a long profile is tens of KB — and nowhere near `MAX_UPLOAD_BYTES`, which
 * guards bytes that never pass through a request body. Counted in UTF-8
 * bytes of `text`, checked before anything is stored.
 */
export const MAX_CAPTURE_BYTES = 2 * 1024 * 1024

/**
 * Mirrors the document_kind enum. There is no `memo` kind: it would collide
 * with `note.kind = 'memo'`. An exported memo PDF is `other` with a
 * `derived_from` edge to its note — provenance, not a genre of file.
 */
export const DOCUMENT_KINDS = [
  'deck',
  'dd',
  'cap_table',
  'legal',
  'article',
  'other',
] as const

export type DocumentKind = (typeof DOCUMENT_KINDS)[number]

export const DOCUMENT_KIND_LABELS: Record<DocumentKind, string> = {
  deck: 'Deck',
  dd: 'Diligence',
  cap_table: 'Cap table',
  legal: 'Legal',
  article: 'Article',
  other: 'Other',
}

interface KindRule {
  readonly kind: DocumentKind
  /** Short tokens that count only as a whole word, never inside a longer one. */
  readonly words: ReadonlyArray<string>
  /** Regex sources matched anywhere in the lower-cased filename. */
  readonly fragments: ReadonlyArray<string>
}

/**
 * The filename rules, checked in order; the first match wins. A short token
 * goes in `words`, never in `fragments` with `\b`: `\b` counts `_` as part of
 * a word, so `Nimbus_Deck_v2` would hide `deck`.
 */
export const KIND_RULES: ReadonlyArray<KindRule> = [
  { kind: 'deck', words: ['deck'], fragments: ['pitch', '\\.pptx?$'] },
  { kind: 'cap_table', words: [], fragments: ['cap[\\s_-]?table', 'captable'] },
  // No `memo` rule: an exported memo is `other` plus a derived_from edge.
  {
    kind: 'dd',
    words: ['dd'],
    fragments: ['diligence', 'data[\\s_-]?room'],
  },
  {
    kind: 'legal',
    words: ['safe', 'sha', 'nda'],
    fragments: ['term[\\s_-]?sheet', 'agreement'],
  },
]

/**
 * A whole word is bounded by anything that is neither a letter nor a digit:
 * `_`, `-`, spaces, dots and brackets separate (`Nimbus_NDA`), letters and
 * digits bind. Digits bind so an opaque id or hash (`3b2dd4e1-…`,
 * `sha256.txt`) never guesses a kind and stays open to the classifier.
 */
function wholeWord(word: string): string {
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`
}

const KIND_PATTERNS: ReadonlyArray<readonly [DocumentKind, RegExp]> =
  KIND_RULES.map(({ kind, words, fragments }) => [
    kind,
    new RegExp([...words.map(wholeWord), ...fragments].join('|'), 'u'),
  ])

/** Filename → the kind a partner would have filed it under anyway. */
export function guessDocumentKind(filename: string): DocumentKind {
  const name = filename.toLowerCase()
  for (const [kind, pattern] of KIND_PATTERNS) {
    if (pattern.test(name)) return kind
  }
  return 'other'
}

/**
 * The kind folders: a folder's whole name → the kind its files are filed
 * under. Keyed by every kind but `other`, so the vocabulary is
 * `DOCUMENT_KINDS` and nothing else.
 */
export const KIND_FOLDER_NAMES: Record<
  Exclude<DocumentKind, 'other'>,
  ReadonlyArray<string>
> = {
  deck: ['deck', 'pitch'],
  legal: ['legal', 'contracts', 'docs'],
  dd: ['financials', 'dd', 'diligence', 'data room'],
  cap_table: ['cap table', 'captable'],
  article: ['press', 'articles'],
}

const KIND_BY_FOLDER: ReadonlyMap<string, DocumentKind> = new Map(
  DOCUMENT_KINDS.flatMap((kind) =>
    kind === 'other'
      ? []
      : KIND_FOLDER_NAMES[kind].map((n): [string, DocumentKind] => [n, kind]),
  ),
)

/**
 * Folder name → the kind its files are, or null. The whole name, any case,
 * separators read as spaces: "DATA ROOM" and "data_room" are `dd`, "Ohmium
 * Data Room" is not.
 */
export function guessKindFromFolder(folderName: string): DocumentKind | null {
  const name = folderName
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim()
  return KIND_BY_FOLDER.get(name) ?? null
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null) return ''
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
