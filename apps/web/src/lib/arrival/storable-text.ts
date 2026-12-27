/** A high surrogate with no low after it, or a low surrogate with no high before it. */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * The text with everything Postgres `jsonb` refuses taken out: every lone
 * surrogate (a preview cut through an emoji ends on one) and every U+0000.
 * Well-formed pairs are kept, so storable text comes back unchanged.
 */
export function storableText(text: string): string {
  return text.replace(LONE_SURROGATE, '').replaceAll('\u0000', '')
}
