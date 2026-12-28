/**
 * The glossary form's Aliases box: one line of text, commas between
 * aliases, and double quotes around an alias that holds a comma itself
 * (`"Series A, extension", SAFE`), as in CSV. A quote opens only as an
 * alias's first non-space character; elsewhere it is literal (`5" disk`).
 * Inside quotes `""` is one literal quote.
 * Pure and client-safe; the form reads and writes the box through this pair.
 */

/**
 * The aliases a box holds, in order. Unquoted space at an alias's ends is
 * trimmed, empties are dropped, and an unclosed quote runs to the end of the
 * box rather than losing what follows it.
 */
export function aliasesFromBox(text: string): Array<string> {
  const aliases: Array<string> = []
  let field = ''
  // The span of `field` that came from inside quotes: never trimmed.
  let quotedFrom = -1
  let quotedTo = -1
  let inQuotes = false

  const finish = () => {
    const alias =
      quotedFrom < 0
        ? field.trim()
        : field.slice(0, quotedFrom).trimStart() +
          field.slice(quotedFrom, quotedTo) +
          field.slice(quotedTo).trimEnd()
    if (alias) aliases.push(alias)
    field = ''
    quotedFrom = -1
    quotedTo = -1
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        field += ch
      }
      quotedTo = field.length
    } else if (ch === '"' && quotedFrom < 0 && field.trim() === '') {
      // Only an alias's first non-space character opens quotes; a quote
      // anywhere else, such as an inch mark, is kept as typed.
      inQuotes = true
      if (quotedFrom < 0) quotedFrom = field.length
      quotedTo = field.length
    } else if (ch === ',') {
      finish()
    } else {
      field += ch
    }
  }
  finish()
  return aliases
}

/**
 * The box text for a list of aliases, joined with `, `. An alias that holds
 * a comma or a quote, or has space at either end, is quoted so that
 * `aliasesFromBox` reads it back unchanged.
 */
export function aliasesToBox(aliases: ReadonlyArray<string>): string {
  return aliases
    .map((alias) =>
      /[",]/.test(alias) || alias !== alias.trim()
        ? `"${alias.replaceAll('"', '""')}"`
        : alias,
    )
    .join(', ')
}
