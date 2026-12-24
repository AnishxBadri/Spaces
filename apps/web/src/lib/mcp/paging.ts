import { Schema } from 'effect'
import { int } from '@spaces/core/attributes/registry'

/**
 * Paging by count for the list tools and `query_records`: a call names a
 * `limit` and an `offset`, and the answer says whether more follow and from
 * where. Each tool keeps one stable order (its sort, the row's id last), so
 * following `next_offset` reads every row once.
 */

/** The sentence each paging tool's description ends its paging with. */
export const NEXT_PAGE =
  'When has_more is true, call again with offset set to next_offset for the next page.'

/** `offset` as every paging tool lists it. */
export const offsetField = (noun: string) =>
  Schema.optional(
    Schema.Number.check(int, Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: `${noun} to skip, as next_offset gives it; default 0`,
    }),
  )

/**
 * `limit` and `offset` for a tool whose cap is `most`, both its default and
 * its most; a larger limit is clamped, as `query_records`' is.
 */
export const pageFields = (most: number, noun: string) => ({
  limit: Schema.optional(
    Schema.Number.check(int, Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: `${noun} to return; default and at most ${String(most)} (more is clamped)`,
    }),
  ),
  offset: offsetField(noun),
})

/** A call's page as the tool's read asks it. */
export type PageInput = {
  readonly limit?: number | undefined
  readonly offset?: number | undefined
}

export type PageWindow = { offset: number; limit: number }

/** The page asked for: the cap by default, never more than it. */
export const pageWindow = (input: PageInput, most: number): PageWindow => ({
  offset: input.offset ?? 0,
  limit: Math.min(input.limit ?? most, most),
})

/** What an answer adds: whether more follow, and where the next page starts. */
export type PageMore = { has_more: boolean; next_offset?: number }

/**
 * `shown` rows answered from `offset` out of `total`. An offset past the end
 * is an empty page with nothing more, never a refusal.
 */
export const pageMore = (
  offset: number,
  shown: number,
  total: number,
): PageMore => {
  const next = offset + shown
  return next < total
    ? { has_more: true, next_offset: next }
    : { has_more: false }
}
