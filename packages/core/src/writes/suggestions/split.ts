import { and, eq, sql } from 'drizzle-orm'
import { suggestion } from '@spaces/db/schema'
import type { Json } from '../../json'
import { readPayload } from '../../ai/decode'
import { heldBack } from '../../ai/space-propose'
import type { PriorProposal } from '../../ai/space-propose'
import { SPLIT_GROUP_MIN, spaceSplitPayloadSchema } from '../../ai/space-split'
import type { SpaceSplitPayload } from '../../ai/space-split'
import type { Actor, Tx } from '../attributes/values'
import { invalid } from './propose'
import type { Reader, Suggestion } from './propose'

/**
 * The proposed split of a crowded space: a `space_split` row on no record,
 * at most one open per parent space. Its proposer and its accept take the
 * parent's lock (`lockSpaceSplit`), so two proposers never both write one
 * and no card names a company an accept is moving meanwhile.
 */

/** A proposed split's payload, decoded — or the validator's refusal, by field. */
export function spaceSplitOf(payload: Json): SpaceSplitPayload {
  const parsed = readPayload(spaceSplitPayloadSchema, payload)
  if (parsed.success) {
    const { parent, companies, ...rest } = parsed.data
    return {
      ...rest,
      parent: { spaceId: parent.spaceId, label: parent.label },
      companies: companies.map((c) => ({ entityId: c.entityId, name: c.name })),
    }
  }
  throw invalid(
    parsed.issues.map((i) => {
      const slug = i.path || 'space_split'
      return { slug, message: `${slug}: ${i.message}` }
    }),
  )
}

/** The lock one parent's split proposer and its accept both take. */
export async function lockSpaceSplit(tx: Tx, parentId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`space_split:${parentId}`}, 0))`,
  )
}

/** Every open or dismissed split of one parent, by the companies it names. */
export async function priorSpaceSplits(
  reader: Reader,
  parentId: string,
): Promise<Array<PriorProposal>> {
  const rows = await reader
    .select({ status: suggestion.status, payload: suggestion.payload })
    .from(suggestion)
    .where(
      and(
        eq(suggestion.kind, 'space_split'),
        sql`${suggestion.status} <> 'accepted'`,
        sql`${suggestion.payload} -> 'parent' ->> 'spaceId' = ${parentId}`,
      ),
    )
  return rows.flatMap((r): Array<PriorProposal> => {
    if (r.status === 'accepted') return []
    const parsed = readPayload(spaceSplitPayloadSchema, r.payload)
    return parsed.success
      ? [
          {
            status: r.status,
            companies: parsed.data.companies.map((c) => c.entityId),
          },
        ]
      : []
  })
}

/**
 * Whether a split of `group` out of one parent is held back: any open
 * split of that parent holds it (one at a time), and a dismissed one of
 * the same group holds it until the group has grown by half (`heldBack`).
 */
export const splitHeldBack = (
  group: ReadonlyArray<string>,
  priors: ReadonlyArray<PriorProposal>,
): boolean => priors.some((p) => p.status === 'open') || heldBack(group, priors)

/**
 * The companies among `ids` filed directly in the live space `spaceId` as
 * `does`, live themselves; empty when the space is gone or archived.
 */
async function stillDirect(
  reader: Reader,
  spaceId: string,
  ids: ReadonlyArray<string>,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const rows = await reader.execute<{ id: string }>(sql`
    select e.id
    from entity_space es
    join entity e on e.id = es.entity_id
    join space s on s.entity_id = es.space_id and s.archived_at is null
    join entity se on se.id = s.entity_id and se.merged_into_id is null
    where es.space_id = ${spaceId}
      and es.strength = 'does'
      and e.id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      and e.kind = 'company'
      and e.merged_into_id is null
      and e.archived_at is null
  `)
  return new Set(rows.rows.map((r) => r.id))
}

export type ProposeSplitInput = {
  payload: SpaceSplitPayload
  runId?: string
  proposedBy: Actor
}

/** What the proposer did: the card, or why there is none. */
export type ProposedSplit =
  | { outcome: 'proposed'; row: Suggestion }
  /** An open split of the parent, or a dismissed one of the group, holds it back. */
  | { outcome: 'held' }
  /** Fewer than three of its companies are still in the parent, or the parent is gone. */
  | { outcome: 'gone' }

/**
 * Propose a split: one `space_split` row on no record, naming only the
 * companies still filed directly in the parent, in the order handed in.
 * Nothing when fewer than `SPLIT_GROUP_MIN` are, or when `splitHeldBack`
 * holds it. Read and insert run under the parent's lock.
 */
export async function proposeSplitWith(
  reader: Reader,
  input: ProposeSplitInput,
): Promise<ProposedSplit> {
  const proposed = spaceSplitOf(input.payload)
  const parentId = proposed.parent.spaceId
  return reader.transaction(async (tx): Promise<ProposedSplit> => {
    await lockSpaceSplit(tx, parentId)
    const left = await stillDirect(
      tx,
      parentId,
      proposed.companies.map((c) => c.entityId),
    )
    const companies = proposed.companies.filter((c) => left.has(c.entityId))
    if (companies.length < SPLIT_GROUP_MIN) return { outcome: 'gone' }
    const group = companies.map((c) => c.entityId)
    if (splitHeldBack(group, await priorSpaceSplits(tx, parentId)))
      return { outcome: 'held' }
    const row = (
      await tx
        .insert(suggestion)
        .values({
          entityId: null,
          kind: 'space_split',
          payload: { ...proposed, companies },
          rationale: `${String(companies.length)} companies stand apart from the rest of ${proposed.parent.label}`,
          refs: [],
          runId: input.runId ?? null,
          proposedByType: input.proposedBy.type,
          proposedById:
            input.proposedBy.type === 'system' ? null : input.proposedBy.id,
        })
        .returning()
    ).at(0)
    if (!row) throw new Error('suggestion insert returned no row')
    return { outcome: 'proposed', row }
  })
}
