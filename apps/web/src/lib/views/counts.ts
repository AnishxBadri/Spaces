import { Effect, Schema } from 'effect'
import { FAILURE_LINES } from '#/lib/failures'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from '@spaces/db'
import { entity, objectDef, view } from '@spaces/db/schema'
import { CORE_OBJECTS } from '@spaces/core/attributes/registry'
import { compileConditions } from './sql'
import { entityValuesResolver } from './resolve'
import { lensRegistry } from './inverse'
import { listScope } from './scope'
import type { SQL } from 'drizzle-orm'
import type { FieldResolver } from './sql'
import type { Condition } from '@spaces/core/views/filter'
import type { ListScope } from './scope'

/**
 * How many records each saved view holds: the number every `ViewChip` prints.
 * - Same predicate as the list page (`compileConditions` inside `listScope`),
 *   so a chip never contradicts the table; the tests walk every op in `OP_LABELS`.
 * - Refuses rather than widens: a view with an unresolvable slug returns
 *   `{ count: null, reason }` and is never compiled into a partial `where`.
 * - One `select` with a `count(*) filter (where …)` per view: one scan per bar.
 * - Kept out of the client-imported server-fns barrel; tests call it directly.
 */

export class ViewCountFailed extends Schema.TaggedError<ViewCountFailed>()(
  'ViewCountFailed',
  { cause: Schema.Defect() },
) {
  override message = FAILURE_LINES.views
}

const query = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ViewCountFailed({ cause }),
  })

/** A chip's number, or why it has none. */
export type ViewCount = { count: number } | { count: null; reason: string }

/**
 * The page's current, unsaved conditions for the view it is showing, so the
 * active chip moves with the table as the Filter popover edits it. Counted
 * through the same program, never stored.
 */
export type LiveConditions = { viewId: string; filter: Array<Condition> }

/** Which list an object row's records are shown on — the page the chip opens. */
export const scopeOf = (object: { id: string; slug: string }): ListScope => {
  if (object.slug === CORE_OBJECTS.company.slug) return { kind: 'company' }
  if (object.slug === CORE_OBJECTS.person.slug) return { kind: 'person' }
  if (object.slug === CORE_OBJECTS.deal.slug) return { kind: 'deal' }
  return { kind: 'custom', objectId: object.id }
}

/**
 * The object's live registry as the list page reads it — the resolver its
 * `where` is compiled with — plus the archived attributes' names, which only
 * name a reason. Shared with the column run, which walks exactly
 * the rows a chip counts.
 */
export type ViewLens = {
  resolve: FieldResolver
  archivedName: ReadonlyMap<string, string>
}

export const viewLensProgram = Effect.fn('viewLensProgram')(function* (
  objectId: string,
): Effect.fn.Return<ViewLens, ViewCountFailed> {
  // Every attribute, archived included: the live ones build the resolver
  // (exactly as the list page does), the archived ones only name a reason.
  const registry = yield* query(() => lensRegistry(objectId))
  return {
    resolve: entityValuesResolver(registry.live),
    archivedName: new Map(registry.archived.map((a) => [a.slug, a.name])),
  }
})

/**
 * A view's conditions compiled to the list page's `where` — or, when any
 * slug does not resolve, the condition that would have been dropped, named
 * by its archived attribute when there is one, and never compiled. A caller
 * that counts or walks rows refuses on `lost`; it never widens.
 */
export function compileViewWhere(
  conditions: ReadonlyArray<Condition>,
  lens: ViewLens,
): { where: SQL } | { lost: string; archived: boolean } {
  const lost = conditions.find((c) => lens.resolve(c.slug) === null)
  if (lost) {
    const name = lens.archivedName.get(lost.slug)
    return name === undefined
      ? { lost: lost.slug, archived: false }
      : { lost: name, archived: true }
  }
  return {
    where: compileConditions([...conditions], lens.resolve) ?? sql`true`,
  }
}

export const countViewsProgram = Effect.fn('countViewsProgram')(function* (
  objectId: string,
  viewIds: Array<string>,
  userId: string,
  live?: LiveConditions,
): Effect.fn.Return<Record<string, ViewCount>, ViewCountFailed> {
  if (viewIds.length === 0) return {}
  const object = yield* query(() =>
    db
      .select({ id: objectDef.id, slug: objectDef.slug })
      .from(objectDef)
      .where(eq(objectDef.id, objectId))
      .then((rows) => rows.at(0)),
  )
  if (!object)
    return Object.fromEntries(
      viewIds.map((id) => [id, { count: null, reason: 'Object not found' }]),
    )

  // The same visibility `listViewsProgram` applies: shared, or the caller's
  // own — and on this object, so an id cannot reach another list's view.
  const views = yield* query(() =>
    db
      .select({ id: view.id, filter: view.filter })
      .from(view)
      .where(
        and(
          eq(view.surface, 'object'),
          eq(view.objectId, objectId),
          inArray(view.id, viewIds),
          or(eq(view.visibility, 'shared'), eq(view.createdBy, userId)),
        ),
      ),
  )
  const lens = yield* viewLensProgram(objectId)

  const out: Record<string, ViewCount> = {}
  const countable: Array<{ id: string; where: SQL }> = []
  const byId = new Map(views.map((v) => [v.id, v.filter]))
  for (const id of viewIds) {
    const stored = byId.get(id)
    if (stored === undefined) {
      out[id] = { count: null, reason: 'View not found' }
      continue
    }
    const conditions = live?.viewId === id ? live.filter : stored
    // Resolve before compiling — `compileConditions` would silently drop
    // the condition and count a wider set than the view names (see above).
    const compiled = compileViewWhere(conditions, lens)
    if ('lost' in compiled) {
      out[id] = {
        count: null,
        reason: `Not counted: it filters on “${compiled.lost}”, which ${compiled.archived ? 'is archived' : 'this list no longer has'}`,
      }
      continue
    }
    countable.push({ id, where: compiled.where })
  }
  if (countable.length === 0) return out

  const selection = Object.fromEntries(
    countable.map((c, i) => [
      `c${i}`,
      sql<number>`(count(*) filter (where ${c.where}))::int`,
    ]),
  )
  const row = yield* query(() =>
    db
      .select(selection)
      .from(entity)
      .where(listScope(scopeOf(object)))
      .then((rows) => rows.at(0)),
  )
  countable.forEach((c, i) => {
    out[c.id] = { count: row?.[`c${i}`] ?? 0 }
  })
  return out
})
