import type { AttributeOptions } from '@spaces/core/attributes/registry'
import { identityFirst } from '#/lib/attributes/identity-first'

/**
 * The deals list's leading attributes, in its order: what a deal is read
 * by. The rest of the registry follows them.
 */
export const DEAL_LEAD_COLUMNS: ReadonlyArray<string> = [
  'stage',
  'value',
  'owner',
  'source',
  'close_date',
]

/** The kind of object a list shows; a custom object's rows are `custom`. */
type ListKind = 'company' | 'person' | 'deal' | 'custom'

type ColumnDef = { slug: string; options: AttributeOptions | null }

/**
 * A target list's attributes in the order its page lays them out: a
 * deal's lead columns first, any other list's identity attributes first.
 */
export function listAttributeOrder<TDef extends ColumnDef>(
  kind: ListKind,
  registry: ReadonlyArray<TDef>,
): Array<TDef> {
  if (kind !== 'deal') return identityFirst(registry)
  return [
    ...DEAL_LEAD_COLUMNS.flatMap((slug) =>
      registry.filter((d) => d.slug === slug),
    ),
    ...registry.filter((d) => !DEAL_LEAD_COLUMNS.includes(d.slug)),
  ]
}

/**
 * Whether a list carries Last contact: a person's, a company's and a
 * deal's do; a custom object's has no interaction stats.
 */
export function hasLastContact(kind: ListKind): boolean {
  return kind !== 'custom'
}

/**
 * A target list's attributes less the relationship's other half: on the
 * tab every row holds this record there, so the half's column would only
 * name it again and a filter on it could only empty the table.
 */
export function withoutPair<TDef extends { slug: string }>(
  registry: ReadonlyArray<TDef>,
  pairSlug: string | null,
): Array<TDef> {
  return registry.filter((d) => d.slug !== pairSlug)
}

/**
 * The columns a relationship tab shows after the name, four in all at
 * most: the target list's next attributes in its order, less the
 * relationship's other half (it would only name this record again), then
 * Last contact where the list has it. A list without it gives a third
 * attribute instead. The list's shown and hidden columns play no part.
 */
export function relationTabColumns<TDef extends ColumnDef>(
  kind: ListKind,
  registry: ReadonlyArray<TDef>,
  pairSlug: string | null,
): { attributes: Array<TDef>; lastContact: boolean } {
  const lastContact = hasLastContact(kind)
  return {
    attributes: withoutPair(listAttributeOrder(kind, registry), pairSlug).slice(
      0,
      lastContact ? 2 : 3,
    ),
    lastContact,
  }
}

/** A relationship tab's opening sort: Last contact newest first, else the name A to Z. */
export function relationTabSort(
  kind: ListKind,
): Array<{ id: string; desc: boolean }> {
  return hasLastContact(kind)
    ? [{ id: 'stat:last_contact', desc: true }]
    : [{ id: 'name', desc: false }]
}
