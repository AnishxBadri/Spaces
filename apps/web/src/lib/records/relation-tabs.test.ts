import { describe, expect, it } from 'vitest'
import type { AttributeOptions } from '@spaces/core/attributes/registry'
import {
  openRecordTab,
  recordSearch,
  relationTabId,
} from '#/lib/records/record-tabs'
import { relationTabDefs, relationTabs } from '#/lib/records/relation-tabs'

/**
 * Which relationship attributes a record shows as tabs, in what order, and
 * what `?tab=` accepts: the registry rows as `listRegistry` gives them,
 * derived halves included.
 */

type Row = {
  slug: string
  name: string
  type: string
  options: AttributeOptions
  pair: { archived: boolean; multi?: boolean; required?: boolean } | null
}

const row = (
  slug: string,
  type: string,
  options: AttributeOptions = {},
  pair: Row['pair'] = null,
): Row => ({ slug, name: slug, type, options, pair })

const live = { archived: false }

const COMPANY: Array<Row> = [
  row('domains', 'domain', { multi: true, identityKey: 'domain' }),
  // Unpaired list: a rail value.
  row('founders', 'record_reference', { targetKind: 'person', multi: true }),
  row(
    'team',
    'record_reference',
    {
      targetKind: 'person',
      multi: true,
      cardinality: 'N:N',
      derived: true,
      inverseOf: 'p-companies',
    },
    { archived: false, multi: true },
  ),
  row(
    'associated_deals',
    'record_reference',
    {
      targetKind: 'deal',
      multi: true,
      cardinality: '1:N',
      derived: true,
      inverseOf: 'd-company',
    },
    { archived: false, multi: false, required: true },
  ),
]

const PERSON: Array<Row> = [
  row('emails', 'email', { multi: true, identityKey: 'email' }),
  row(
    'companies',
    'record_reference',
    {
      targetKind: 'company',
      multi: true,
      cardinality: 'N:N',
      inverseOf: 'c-team',
    },
    live,
  ),
  row('first_name', 'text'),
  row(
    'deals',
    'record_reference',
    {
      targetKind: 'deal',
      multi: true,
      cardinality: 'N:N',
      derived: true,
      inverseOf: 'd-people',
    },
    live,
  ),
]

const DEAL: Array<Row> = [
  row('stage', 'status'),
  // The single side: a rail value.
  row(
    'company',
    'record_reference',
    {
      targetKind: 'company',
      multi: false,
      required: true,
      cardinality: 'N:1',
      inverseOf: 'c-deals',
    },
    live,
  ),
  row(
    'people',
    'record_reference',
    {
      targetKind: 'person',
      multi: true,
      cardinality: 'N:N',
      inverseOf: 'p-deals',
    },
    live,
  ),
  row('referred_by', 'record_reference', {
    targetKind: 'person',
    multi: false,
  }),
]

const VEHICLE: Array<Row> = [
  row('plate', 'text'),
  // Owner of a 1:N to a custom object: this side holds one.
  row(
    'garage',
    'record_reference',
    {
      targetObjectId: 'garages',
      multi: false,
      cardinality: 'N:1',
      inverseOf: 'g-vehicles',
    },
    live,
  ),
  // A derived 1:N half, many from this side by its cardinality alone.
  row(
    'service_visits',
    'record_reference',
    {
      targetObjectId: 'visits',
      cardinality: '1:N',
      derived: true,
      inverseOf: 'v-vehicle',
    },
    live,
  ),
  row(
    'drivers',
    'record_reference',
    {
      targetKind: 'person',
      multi: true,
      cardinality: 'N:N',
      inverseOf: 'p-driven',
    },
    live,
  ),
  // The derived half of an archived owner stores nothing.
  row(
    'past_owners',
    'record_reference',
    {
      targetKind: 'person',
      multi: true,
      cardinality: 'N:N',
      derived: true,
      inverseOf: 'p-owned',
    },
    { archived: true },
  ),
  // Paired once, its pair since gone.
  row(
    'orphans',
    'record_reference',
    { targetKind: 'person', multi: true, inverseOf: 'gone' },
    null,
  ),
]

const slugs = (defs: ReadonlyArray<Row>) =>
  relationTabDefs(defs).map((d) => d.slug)

describe('relationship tabs', () => {
  it('gives a company Team and Associated deals, never Founders', () => {
    expect(slugs(COMPANY)).toEqual(['team', 'associated_deals'])
  })

  it('gives a person Companies and Deals, either half', () => {
    expect(slugs(PERSON)).toEqual(['companies', 'deals'])
  })

  it('gives a deal People, never its single Company', () => {
    expect(slugs(DEAL)).toEqual(['people'])
  })

  it("gives a custom object's many sides in registry order", () => {
    expect(slugs(VEHICLE)).toEqual(['service_visits', 'drivers'])
  })

  it('counts what the resolver holds on the matching half, 0 when none', () => {
    expect(
      relationTabs(PERSON, [
        { slug: 'companies', derived: false, items: [1, 2] },
        // The same slug on the other half is another relationship.
        { slug: 'deals', derived: false, items: [1] },
      ]),
    ).toEqual([
      { id: 'companies', label: 'companies', count: 2 },
      { id: 'deals', label: 'deals', count: 0 },
    ])
  })
})

describe('?tab=', () => {
  it('takes a static tab or a slug-shaped id, and nothing else', () => {
    expect(recordSearch.parse({ tab: 'files' })).toEqual({ tab: 'files' })
    expect(recordSearch.parse({ tab: 'team' })).toEqual({ tab: 'team' })
    expect(recordSearch.parse({ tab: 'rel:notes' })).toEqual({
      tab: 'rel:notes',
    })
    expect(recordSearch.parse({ tab: 'Team!' })).toEqual({ tab: undefined })
    expect(recordSearch.parse({ tab: 4 })).toEqual({ tab: undefined })
  })

  it("opens a record's relationship tab, else Overview", () => {
    const ids = relationTabs(COMPANY, []).map((t) => t.id)
    expect(openRecordTab('team', ids)).toBe('team')
    expect(openRecordTab('history', ids)).toBe('history')
    expect(openRecordTab('founders', ids)).toBe('overview')
    expect(openRecordTab('context', ids)).toBe('overview')
    expect(openRecordTab(undefined, ids)).toBe('overview')
  })

  it('leaves a static word to its static tab', () => {
    expect(relationTabId('notes')).toBe('rel:notes')
    expect(relationTabId('team')).toBe('team')
  })
})
