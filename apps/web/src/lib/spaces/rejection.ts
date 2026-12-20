/** When one of a space's criteria lines began and, if it has, ended. */
export type CriteriaLineDates = { createdAt: Date; endedAt: Date | null }

/**
 * Whether a person's rejection of a space for a record still keeps that
 * space from being proposed to it again. It stands while the space's
 * criteria are the ones it was judged against: decided after every line of
 * them began and after every one that ended. Once the criteria change, the
 * space is open to the record again; a space that never had criteria keeps
 * its rejections for good.
 *
 * `criteria` is every criteria line the space has had, live or ended.
 */
export function rejectionStands(
  decidedAt: Date,
  criteria: ReadonlyArray<CriteriaLineDates>,
): boolean {
  return criteria.every(
    (line) =>
      line.createdAt < decidedAt &&
      (line.endedAt === null || line.endedAt < decidedAt),
  )
}
