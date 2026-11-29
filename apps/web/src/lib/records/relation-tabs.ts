import { holdsMany, isDerived } from '@spaces/core/attributes/relationship'
import type { AttributeOptions } from '@spaces/core/attributes/registry'
import { pairSectionDefs } from '#/lib/records/rail-defs'
import { relationTabId } from '#/lib/records/record-tabs'
import type { RecordTabId } from '#/lib/records/record-tabs'

/** A registry row as the relationship tabs read it. */
export type RelationTabSource = {
  slug: string
  name: string
  type: string
  options: AttributeOptions
  /** The other half; `multi`/`required` say what it must hold. */
  pair: {
    archived: boolean
    multi?: boolean | undefined
    required?: boolean | undefined
  } | null
}

/**
 * Whether this side of a relationship holds many records: its own `multi`,
 * or a cardinality whose far end is `N` read from this side.
 */
export function holdsManyHere(def: {
  options: Pick<AttributeOptions, 'multi' | 'cardinality'>
}): boolean {
  return (
    def.options.multi === true ||
    (def.options.cardinality !== undefined &&
      holdsMany(def.options.cardinality))
  )
}

/**
 * The relationships a record shows as tabs, in registry order: the many
 * side of a paired `record_reference`, either half. The single side (a
 * deal's Company) and an unpaired list (a company's Founders) stay rail
 * values, and a derived half whose owner is archived holds nothing, as the
 * rail's sections leave it out.
 */
export function relationTabDefs<TDef extends RelationTabSource>(
  defs: ReadonlyArray<TDef>,
): Array<TDef> {
  return pairSectionDefs(defs, []).filter(holdsManyHere)
}

/**
 * Whether a row can leave the relationship from this side. Not when this
 * is the derived half of a required single owner (a company's Associated
 * deals): unlinking would clear the deal's Company.
 */
export function canUnlink(def: RelationTabSource): boolean {
  return !(
    isDerived(def) &&
    def.pair?.required === true &&
    def.pair.multi !== true
  )
}

/** A relationship tab as the record's bar draws it. */
export type RelationTab = {
  id: RecordTabId
  label: string
  count: number
}

/**
 * Each relationship tab with its count: how many records the resolver
 * gives this record on that half (`halves`), the same rows its rail
 * section lists.
 */
export function relationTabs(
  defs: ReadonlyArray<RelationTabSource>,
  halves: ReadonlyArray<{
    slug: string
    derived: boolean
    items: ReadonlyArray<unknown>
  }>,
): Array<RelationTab> {
  return relationTabDefs(defs).map((def) => ({
    id: relationTabId(def.slug),
    label: def.name,
    count:
      halves.find((h) => h.slug === def.slug && h.derived === isDerived(def))
        ?.items.length ?? 0,
  }))
}

/**
 * The tab a relationship's rail section opens with `All n ›`, or none when
 * the relationship has no tab.
 */
export function relationTabOf(
  tabs: ReadonlyArray<RelationTab>,
  slug: string,
): RecordTabId | undefined {
  const id = relationTabId(slug)
  return tabs.some((t) => t.id === id) ? id : undefined
}

/**
 * The value a relationship's half takes when one record joins or leaves
 * it, from the records it `held`: a list on a many side, else one id or
 * null. Leaving a single side that holds another record changes nothing.
 */
export function relationNext(
  held: ReadonlyArray<string>,
  id: string,
  action: 'link' | 'unlink',
  multi: boolean,
): string | Array<string> | null {
  if (multi)
    return action === 'link'
      ? held.includes(id)
        ? [...held]
        : [...held, id]
      : held.filter((h) => h !== id)
  if (action === 'link') return id
  const one = held.at(0) ?? null
  return one === id ? null : one
}
