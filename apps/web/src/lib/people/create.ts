import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { resolveEntity } from '@spaces/core/writes/entities/resolve'
import { enqueueSourceEmbed } from '#/lib/ai/enqueue-embed'
import { drainEventsProgram } from '#/lib/events/emit'
import { afterValuesWrite } from '#/lib/records/after-values-write'
import { serverQueryIn } from '#/lib/server/query'
import { setPersonCompanyProgram } from './companies'

const serverQuery = serverQueryIn('people')

export type CreatePersonData = {
  readonly name: string
  readonly email?: string | undefined
  readonly companyId?: string | undefined
  /** attribute values set in the create dialog — win over defaults */
  readonly values?: { readonly [slug: string]: unknown } | undefined
}

/**
 * The create dialog's person: resolved by name and email, the picked company
 * linked, the birth logged.
 * - Outside the server-fn modules so a test calls it without a request.
 */
export const createPersonProgram = Effect.fn('createPersonProgram')(function* (
  data: CreatePersonData,
  actorId: string,
) {
  // Resolve, embed and emit fail as they always have: their messages are
  // what the create dialog shows.
  const { reembed, emit, ...result } = yield* Effect.promise(() =>
    resolveEntity({
      kind: 'person',
      name: data.name,
      keys: data.email ? { email: data.email } : undefined,
      source: { class: 'manual' },
      createdBy: actorId,
      values: data.values,
    }),
  )
  // The birth's embeddable values, queued once the resolve has returned —
  // core hands them back rather than reaching the queue.
  for (const s of reembed) yield* Effect.promise(() => enqueueSourceEmbed(s))
  // A manual birth's `entity.created`, in the outbox; null on an attach.
  if (emit !== null) yield* drainEventsProgram()
  // The picked company joins the person's `companies` through the one
  // write path — on an attach too, where birth values are not written —
  // and runs the steps a link made from the rail runs.
  const companyId = data.companyId
  if (companyId) {
    const linked = yield* setPersonCompanyProgram({
      personId: result.entityId,
      companyId,
      action: 'link',
      actor: { type: 'user', id: actorId },
    })
    if (linked) yield* afterValuesWrite(linked)
  }
  if (result.action === 'created') {
    yield* serverQuery(
      () =>
        db.insert(activity).values({
          actorId,
          verb: 'person.created',
          subjectEntityId: result.entityId,
        }),
      'savePerson',
    )
  }
  const [row] = yield* serverQuery(
    () =>
      db
        .select({ name: entity.canonicalName })
        .from(entity)
        .where(eq(entity.id, result.entityId)),
    'savePerson',
  )
  return { ...result, name: row.name }
})
