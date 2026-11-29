import { Schema } from 'effect'

/**
 * A check that never refuses: it only adds JSON Schema keywords to what
 * Effect generates for the schema it sits on. For what an encoded side cannot
 * say of itself, such as an opaque declaration's shape or a bound that a
 * transformation applies after decoding. Client-safe.
 */
export const advertise = <T>(keywords: {
  readonly [keyword: string]: unknown
}) => Schema.makeFilter((_: T) => undefined, { toJsonSchema: () => keywords })
