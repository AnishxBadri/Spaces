import { Effect, Schema } from 'effect'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, space, term } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { template } from '@spaces/db/schema/templates'
import type { Json } from '@spaces/core/json'
import { liveDefinition } from '@spaces/core/writes/standing/read'
import { setTermDefinitionLine } from '@spaces/core/writes/standing/write'
import { createSpaceRowProgram } from '#/lib/server/shared'
import type { ParentSpaceNotFound } from '#/lib/server/shared'
import { serverQueryIn } from '#/lib/server/query'
import type { ServerQueryFailed } from '#/lib/server/query'

/**
 * Space-template capture and stamp, minus the request context, so the suite
 * can drive them. Kept out of the server-fn modules: a plain export there
 * keeps its imports alive in the client bundle.
 */

const serverQuery = serverQueryIn('templates')

/** The space or template a capture or stamp was asked for is gone. */
class TemplateSourceNotFound extends Schema.TaggedError<TemplateSourceNotFound>()(
  'TemplateSourceNotFound',
  { message: Schema.String },
) {}

type SpaceManifest = {
  terms: Array<{ name: string; definition: string }>
  children: Array<{ name: string } & SpaceManifest>
}

/** One stored space-template body, read back — a decode, not an assertion. */
function toSpaceManifest(body: Json): SpaceManifest {
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    return { terms: [], children: [] }
  const named = (v: Json): string =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? String(v.name ?? '')
      : ''
  const terms = Array.isArray(body.terms)
    ? body.terms.flatMap((t) =>
        t !== null && typeof t === 'object' && !Array.isArray(t)
          ? [{ name: named(t), definition: String(t.definition ?? '') }]
          : [],
      )
    : []
  const children = Array.isArray(body.children)
    ? body.children.map((c) => ({ ...toSpaceManifest(c), name: named(c) }))
    : []
  return { terms, children }
}

export const saveSpaceAsTemplateProgram = Effect.fn(
  'saveSpaceAsTemplateProgram',
)(function* (actorId: string, data: { spaceId: string; name: string }) {
  const spaces = yield* serverQuery(
    () =>
      db
        .select({
          id: space.entityId,
          parentId: space.parentId,
          name: entity.canonicalName,
        })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId)),
    'saveTemplate',
  )
  const terms = yield* serverQuery(
    () =>
      db
        .select({
          spaceId: term.spaceId,
          name: term.name,
          definition: liveDefinition(term.entityId),
        })
        .from(term),
    'saveTemplate',
  )
  const byParent = new Map<string | null, Array<(typeof spaces)[number]>>()
  for (const s of spaces) {
    const list = byParent.get(s.parentId) ?? []
    list.push(s)
    byParent.set(s.parentId, list)
  }
  const capture = (id: string): SpaceManifest => ({
    // Names and skeletons only, never content — a scaffold that copied
    // memos would smuggle one market's research into another.
    terms: terms
      .filter((t) => t.spaceId === id)
      .map((t) => ({ name: t.name, definition: t.definition })),
    children: (byParent.get(id) ?? []).map((c) => ({
      name: c.name,
      ...capture(c.id),
    })),
  })
  const root = spaces.find((s) => s.id === data.spaceId)
  if (!root)
    return yield* new TemplateSourceNotFound({ message: 'Space not found' })
  const body = capture(data.spaceId)
  const [t] = yield* serverQuery(
    () =>
      db
        .insert(template)
        .values({
          kind: 'space',
          name: data.name,
          body: body,
          createdBy: actorId,
        })
        .returning({ id: template.id }),
    'saveTemplate',
  )
  return { id: t.id }
})

/**
 * One space of a manifest stamped under `parentId`, then its children.
 * Stamping is idempotent-ish: an existing same-named child is reused, never
 * duplicated — same insert-if-absent philosophy as the system attribute
 * seeder.
 */
const stampSpaceManifestProgram = Effect.fn('stampSpaceManifestProgram')(
  function* (
    actorId: string,
    name: string,
    m: SpaceManifest,
    parentId: string | undefined,
  ): Effect.fn.Return<string, ServerQueryFailed | ParentSpaceNotFound> {
    const existing = yield* serverQuery(
      () =>
        db
          .select({ id: space.entityId })
          .from(space)
          .innerJoin(entity, eq(entity.id, space.entityId))
          .where(
            and(
              parentId ? eq(space.parentId, parentId) : isNull(space.parentId),
              eq(entity.canonicalName, name),
            ),
          ),
      'saveSpace',
    )
    const id =
      existing.at(0)?.id ??
      (yield* createSpaceRowProgram(name, parentId ?? null, actorId))
    // Everything the space's glossary already reads: its own terms, its
    // ancestors' and the workspace-wide ones.
    const inScope = yield* serverQuery(
      () =>
        db
          .select({
            spaceId: term.spaceId,
            name: term.name,
            definition: liveDefinition(term.entityId),
            // 0 for a workspace-wide term, so any ancestor outranks it.
            depth: sql<number>`coalesce((
              select nlevel(owner.path) from space owner
              where owner.entity_id = ${term.spaceId}
            ), 0)`.mapWith(Number),
          })
          .from(term)
          .where(
            or(
              isNull(term.spaceId),
              sql`${term.spaceId} in (
                select anc.entity_id from space anc
                join space self on self.entity_id = ${id}
                where anc.path @> self.path
              )`,
            ),
          ),
      'saveSpace',
    )
    const own = new Set(
      inScope.filter((x) => x.spaceId === id).map((x) => x.name.toLowerCase()),
    )
    // The space reads the nearest namesake, so only it decides: the same text
    // would show twice; other text means the copy is the template's override.
    const nearest = new Map<string, { depth: number; texts: Set<string> }>()
    for (const x of inScope) {
      if (x.spaceId === id) continue
      const lower = x.name.toLowerCase()
      const at = nearest.get(lower)
      if (at && at.depth > x.depth) continue
      if (at && at.depth === x.depth) at.texts.add(x.definition.trim())
      else
        nearest.set(lower, {
          depth: x.depth,
          texts: new Set([x.definition.trim()]),
        })
    }
    for (const tm of m.terms) {
      if (own.has(tm.name.toLowerCase())) continue
      if (nearest.get(tm.name.toLowerCase())?.texts.has(tm.definition.trim()))
        continue
      const [ent] = yield* serverQuery(
        () =>
          db
            .insert(entity)
            .values({
              kind: 'term',
              canonicalName: tm.name,
              createdBy: actorId,
            })
            .returning({ id: entity.id }),
        'saveSpace',
      )
      yield* serverQuery(
        () =>
          db.transaction(async (tx) => {
            await tx.insert(term).values({
              entityId: ent.id,
              name: tm.name,
              spaceId: id,
            })
            await setTermDefinitionLine(tx, actorId, ent.id, tm.definition)
          }),
        'saveSpace',
      )
    }
    for (const child of m.children) {
      yield* stampSpaceManifestProgram(actorId, child.name, child, id)
    }
    return id
  },
)

export const applySpaceTemplateProgram = Effect.fn('applySpaceTemplateProgram')(
  function* (
    actorId: string,
    data: {
      readonly templateId: string
      readonly name: string
      readonly parentId?: string | undefined
    },
  ) {
    const t = (yield* serverQuery(
      () =>
        db
          .select()
          .from(template)
          .where(
            and(eq(template.id, data.templateId), eq(template.kind, 'space')),
          ),
      'saveSpace',
    )).at(0)
    if (!t)
      return yield* new TemplateSourceNotFound({
        message: 'Template not found',
      })
    const manifest = toSpaceManifest(t.body)
    const rootId = yield* stampSpaceManifestProgram(
      actorId,
      data.name,
      manifest,
      data.parentId,
    )
    yield* serverQuery(
      () =>
        db.insert(activity).values({
          actorId,
          verb: 'space.created',
          subjectEntityId: rootId,
        }),
      'saveSpace',
    )
    return { id: rootId }
  },
)
