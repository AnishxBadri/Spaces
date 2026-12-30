import { Effect, Schema } from 'effect'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, entitySpace, space } from '@spaces/db/schema'
import { liveCriteria } from '@spaces/core/writes/standing/read'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { EXAMPLES_PER_SPACE } from '@spaces/core/writes/filings/write'
import { FAILURE_LINES } from '#/lib/failures'
import { enqueueSourceEmbedProgram } from '#/lib/ai/enqueue-embed'
import { sensitivityFor } from '#/lib/ai/sensitivity-for'
import { readEmbeddingPinProgram } from '#/lib/ai/embedding-pin'

/**
 * A space's fingerprint: the text its `space` chunks are cut from, which the
 * shortlist compares a company's own chunks against. The text is the
 * space's path, its live criteria line, and the name and description of
 * each example company; a space with no examples uses its five most
 * recently pinned companies (by `placed_at`, the day the pin was made or
 * confirmed).
 * - Read when the embed job runs, so a burst of changes is one cut.
 * - An archived space, or one under an archived ancestor, reads as empty,
 *   which deletes its chunks.
 * - A company that resolves sensitive is left out of a space that does not:
 *   the space's text egresses on the space's own route.
 */

export class FingerprintReadFailed extends Schema.TaggedError<FingerprintReadFailed>()(
  'FingerprintReadFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.ai
}

const read = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new FingerprintReadFailed({ cause }),
  })

export type FingerprintCompany = { name: string; description: string | null }

/** The fingerprint as text, from what was read. Pure. */
export function fingerprintText(f: {
  path: ReadonlyArray<string>
  criteria: string | null
  companies: ReadonlyArray<FingerprintCompany>
}): string {
  const lines = [f.path.join(' / ')]
  if (f.criteria !== null && f.criteria.trim() !== '')
    lines.push(`Criteria: ${f.criteria.trim()}`)
  if (f.companies.length > 0) {
    lines.push('Companies:')
    for (const c of f.companies) {
      const description = c.description?.trim() ?? ''
      lines.push(description === '' ? c.name : `${c.name}: ${description}`)
    }
  }
  return lines.join('\n')
}

/** The companies a fingerprint names: examples, else the latest pins. */
const companiesOf = (spaceId: string, examplesOnly: boolean) =>
  read(() =>
    db
      .select({
        id: entity.id,
        name: entity.canonicalName,
        values: entity.values,
      })
      .from(entitySpace)
      .innerJoin(entity, eq(entity.id, entitySpace.entityId))
      .where(
        and(
          eq(entitySpace.spaceId, spaceId),
          eq(entity.kind, 'company'),
          isNull(entity.mergedIntoId),
          isNull(entity.archivedAt),
          examplesOnly
            ? eq(entitySpace.isExample, true)
            : // A pin: the filings writer's `isAppRow`, negated.
              sql`not (${entitySpace.source} = 'ai' and ${entitySpace.createdBy} is null)`,
        ),
      )
      .orderBy(desc(entitySpace.placedAt), entity.id)
      .limit(EXAMPLES_PER_SPACE),
  )

/**
 * The space's fingerprint text now: null when the space is gone, `''` when
 * it is archived.
 */
export const spaceFingerprintProgram = Effect.fn('spaceFingerprint')(function* (
  spaceId: string,
): Effect.fn.Return<string | null, FingerprintReadFailed> {
  const row = (yield* read(() =>
    db
      .select({
        mergedIntoId: entity.mergedIntoId,
        criteria: liveCriteria(space.entityId),
        archived: sql<boolean>`exists (
          select 1 from space arch
          where arch.path @> ${space.path} and arch.archived_at is not null
        )`,
        path: sql<Array<string>>`array(
          select ae.canonical_name from space anc
          join entity ae on ae.id = anc.entity_id
          where anc.path @> ${space.path}
          order by nlevel(anc.path)
        )`,
      })
      .from(space)
      .innerJoin(entity, eq(entity.id, space.entityId))
      .where(eq(space.entityId, spaceId)),
  )).at(0)
  if (row === undefined || row.mergedIntoId !== null) return null
  if (row.archived) return ''

  const examples = yield* companiesOf(spaceId, true)
  const named =
    examples.length > 0 ? examples : yield* companiesOf(spaceId, false)

  const spaceSensitive = yield* sensitivityFor(spaceId).pipe(
    Effect.map((s) => s.sensitivity === 'sensitive'),
    Effect.mapError((cause) => new FingerprintReadFailed({ cause })),
  )
  const companies: Array<FingerprintCompany> = []
  for (const c of named) {
    if (!spaceSensitive) {
      const own = yield* sensitivityFor(c.id).pipe(
        Effect.mapError((cause) => new FingerprintReadFailed({ cause })),
      )
      if (own.sensitivity === 'sensitive') continue
    }
    const description = c.values['description']
    companies.push({
      name: c.name,
      description: typeof description === 'string' ? description : null,
    })
  }
  return fingerprintText({ path: row.path, criteria: row.criteria, companies })
})

/** Queue each space's fingerprint rebuild, after the write that changed it. */
export const enqueueSpaceFingerprintsProgram = Effect.fn(
  'enqueueSpaceFingerprints',
)(function* (spaceIds: ReadonlyArray<string>) {
  for (const id of new Set(spaceIds))
    yield* enqueueSourceEmbedProgram(spaceSource(id))
})

/**
 * A rename or move changes the path of the space and of every space below
 * it, so each of their fingerprints is rebuilt.
 */
export const refingerprintSubtreeProgram = Effect.fn('refingerprintSubtree')(
  function* (spaceId: string) {
    const ids = yield* read(() =>
      db.execute<{ id: string }>(sql`
        select below.entity_id as id
        from space s
        join space below on below.path <@ s.path
        where s.entity_id = ${spaceId}::uuid
        order by below.entity_id
      `),
    )
    yield* enqueueSpaceFingerprintsProgram(ids.rows.map((r) => r.id))
  },
)

/**
 * The catch-up for spaces no trigger has fingerprinted (those made before
 * fingerprints, by an import or a template): one read of every live space
 * with no `space` chunk, and one embed queued for each. Keyed on the space,
 * so a tick that lands while a job waits queues nothing new. Nothing is
 * queued with no embedding model set. Never fails; the next tick retries.
 */
export const enqueueMissingFingerprintsProgram = Effect.fn(
  'enqueueMissingFingerprints',
)(function* () {
  const pin = yield* readEmbeddingPinProgram().pipe(
    Effect.catch((failure) =>
      Effect.logWarning('fingerprint catch-up: pin read failed', failure).pipe(
        Effect.as(null),
      ),
    ),
  )
  if (pin === null) return 0
  const missing = yield* read(() =>
    db.execute<{ id: string }>(sql`
      select s.entity_id as id
      from space s
      join entity e on e.id = s.entity_id and e.merged_into_id is null
      where not exists (
          select 1 from space arch
          where arch.path @> s.path and arch.archived_at is not null
        )
        and not exists (
          select 1 from chunk c
          where c.entity_id = s.entity_id and c.source_kind = 'space'
        )
      order by s.entity_id
    `),
  ).pipe(
    Effect.catch((failure) =>
      Effect.logWarning('fingerprint catch-up: read failed', failure).pipe(
        Effect.as({ rows: [] }),
      ),
    ),
  )
  const ids = missing.rows.map((r) => r.id)
  yield* enqueueSpaceFingerprintsProgram(ids)
  return ids.length
})
