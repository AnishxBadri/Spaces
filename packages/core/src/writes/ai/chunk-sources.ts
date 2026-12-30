import { and, eq } from 'drizzle-orm'
import type { db } from '@spaces/db'
import { chunk } from '@spaces/db/schema'
import type { entity } from '@spaces/db/schema'

/**
 * Which texts beyond a document's are chunked, and the key that gets them
 * chunked once.
 *
 * - Kept light: `saveNoteProgram` and `setValuesInTx` import this, not the
 *   embed program, which pulls in every provider adapter.
 * - No enqueue here: the queue reads DATABASE_URL and core may not read the
 *   environment. Write paths hand back `reembed`; `enqueueSourceEmbed` queues.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

type EntityKind = (typeof entity.$inferSelect)['kind']

/**
 * The sources this module enqueues; documents have `document.embed`. A
 * `space` source is a space's fingerprint, keyed on the space's entity id.
 */
export type EmbedSource =
  | { entityId: string; sourceKind: 'note'; sourceKey: '' }
  | { entityId: string; sourceKind: 'attribute'; sourceKey: string }
  | { entityId: string; sourceKind: 'space'; sourceKey: '' }

/**
 * The attribute values that are chunked, by the kind of record carrying
 * them. A write through the one write path to one of these enqueues the
 * embed after commit, and a clear deletes its chunks in the write's own
 * transaction (`setValuesInTx`). Keyed by kind as well as slug so
 * a custom object's own `close_reason` is not swept in by name.
 *
 * Adding one is adding a line: the embed-source reader takes
 * any text value, and the semantic lane joins `chunk` on `entity_id` without
 * filtering `source_kind`, so a new entry is searchable with no query change.
 */
export const EMBEDDABLE_ATTRIBUTES: ReadonlyArray<{
  kind: EntityKind
  slug: string
}> = [
  { kind: 'deal', slug: 'close_reason' },
  { kind: 'company', slug: 'description' },
]

export function isEmbeddableAttribute(kind: string, slug: string): boolean {
  return EMBEDDABLE_ATTRIBUTES.some((a) => a.kind === kind && a.slug === slug)
}

export const noteSource = (entityId: string): EmbedSource => ({
  entityId,
  sourceKind: 'note',
  sourceKey: '',
})

export const attributeSource = (
  entityId: string,
  slug: string,
): EmbedSource => ({ entityId, sourceKind: 'attribute', sourceKey: slug })

/** A space's fingerprint: its path, live criteria and examples. */
export const spaceSource = (spaceId: string): EmbedSource => ({
  entityId: spaceId,
  sourceKind: 'space',
  sourceKey: '',
})

/**
 * One queued job per source at a time: `chunk.embed` is created with the
 * `stately` policy (one queued and one active per key), so the burst of
 * autosaves a note sends while someone types coalesces into the one queued
 * job — which reads the latest body when it runs — while a save that lands
 * after that job started queues exactly one more.
 */
export const embedSourceKey = (s: EmbedSource): string =>
  `${s.sourceKind}:${s.sourceKey}:${s.entityId}`

/** A source's chunks, gone — the clear half, inside the caller's write. */
export async function deleteSourceChunks(
  tx: Tx,
  s: EmbedSource,
): Promise<void> {
  await tx
    .delete(chunk)
    .where(
      and(
        eq(chunk.entityId, s.entityId),
        eq(chunk.sourceKind, s.sourceKind),
        eq(chunk.sourceKey, s.sourceKey),
      ),
    )
}
