import { describe, expect, it } from 'vitest'
import { CORE_IDENTITY_KEYS } from '../attributes/registry'
import { specFor, validateMapping } from './mapping'
import {
  nameFromReference,
  readRow,
  verdictSentence,
  whyOf,
  withReferences,
} from './plan'
import type { Mapping, MappingAttribute, MappingRegistry } from './mapping'
import type { PlanCounts, ReadRow } from './plan'
import type {
  ReferenceColumn,
  ReferenceOutcome,
  RelatedLookup,
} from './references'

/**
 * One row, three records: a deal row's `related` columns fill the company
 * and the founder its references make or find. Pure — the lookups are
 * handed in.
 */

const attr = (
  id: string,
  slug: string,
  type: MappingAttribute['type'],
  extra: Partial<MappingAttribute> = {},
): MappingAttribute => ({
  id,
  slug,
  name: slug,
  type,
  options: {},
  archived: false,
  ...extra,
})

const deals: MappingRegistry = {
  identityKeys: [],
  attributes: [
    attr('a-company', 'company', 'record_reference', { name: 'Company' }),
    attr('a-people', 'people', 'record_reference', {
      name: 'People',
      options: { multi: true },
    }),
    attr('a-stage', 'stage', 'status'),
  ],
  nameFrom: 'a-company',
  related: {
    'a-company': {
      objectId: 'o-companies',
      kind: 'company',
      singular: 'Company',
      plural: 'Companies',
      identityKeys: [...CORE_IDENTITY_KEYS],
      attributes: [
        attr('c-description', 'description', 'text', { name: 'Description' }),
        attr('c-founded', 'founded', 'date', { name: 'Founded' }),
        attr('c-team', 'team', 'record_reference'),
      ],
    },
    'a-people': {
      objectId: 'o-people',
      kind: 'person',
      singular: 'Person',
      plural: 'People',
      identityKeys: ['email'],
      attributes: [],
    },
  },
}

const companyColumn: ReferenceColumn = {
  type: 'record',
  column: 0,
  attributeId: 'a-company',
  multi: false,
  required: true,
  createMissing: true,
  target: {
    objectId: 'o-companies',
    kind: 'company',
    singular: 'Company',
    plural: 'Companies',
    identityKeys: [...CORE_IDENTITY_KEYS],
    creator: 'resolveEntity',
  },
}

const mapping: Mapping = [
  { target: 'attribute', attributeId: 'a-company', createMissing: true },
  {
    target: 'related',
    via: 'a-company',
    field: { kind: 'identity', key: 'domain' },
  },
  {
    target: 'related',
    via: 'a-company',
    field: { kind: 'attribute', attributeId: 'c-description' },
  },
]

/** A row read, its related domain normalised as the web half would. */
function read(cells: Array<string>, m: Mapping = mapping): ReadRow {
  const row = readRow(cells, m, deals)
  const company = row.related?.['a-company']
  if (company?.keys.domain !== undefined)
    company.identity = {
      domain: company.keys.domain.replace(/^https?:\/\//, ''),
    }
  return row
}

const lookupOf = (outcome: ReferenceOutcome) =>
  new Map([[0, new Map([['acme', outcome]])]])

const columns = new Map([[0, companyColumn]])

const none: RelatedLookup = { byKey: new Map(), keyed: new Map() }

describe('a related column', () => {
  it('reads as the referenced field and claims it once', () => {
    expect(specFor(mapping[1], deals)?.type).toBe('domain')
    expect(specFor(mapping[2], deals)?.type).toBe('text')
    const twice: Mapping = [...mapping, mapping[1]]
    expect(
      validateMapping(twice, deals, ['Company', 'Website', 'About', 'Site']),
    ).toEqual([
      {
        column: 3,
        reason: 'B · Website and D · Site map to the same field',
      },
    ])
  })

  it('is refused, never dropped, when no column maps its reference', () => {
    const stranded: Mapping = [{ target: 'name' }, mapping[1]]
    expect(validateMapping(stranded, deals, ['Deal', 'Website'])).toEqual([
      {
        column: 1,
        reason:
          'B · Website fills the company, but no column is mapped to Company',
      },
    ])
  })

  it('offers no reference of a reference', () => {
    const nested: Mapping = [
      mapping[0],
      {
        target: 'related',
        via: 'a-company',
        field: { kind: 'attribute', attributeId: 'c-team' },
      },
    ]
    expect(specFor(nested[1], deals)).toBeNull()
    expect(validateMapping(nested, deals, ['Company', 'Team'])).toHaveLength(1)
  })

  it('lets a deal with no name column take its company', () => {
    expect(validateMapping(mapping, deals, null)).toEqual([])
    const row = withReferences(
      read(['Acme', 'https://acme.com', 'Builds things.']),
      columns,
      lookupOf({ status: 'missing', identity: null }),
      none,
    )
    expect(nameFromReference(row, deals.nameFrom).name).toBe('Acme')
  })
})

describe("the referenced record, on the row's own keys", () => {
  const cells = ['Acme', 'https://acme.com', 'Builds things.']

  it('plans a create carrying the row’s key and fields', () => {
    const row = withReferences(
      read(cells),
      columns,
      lookupOf({ status: 'missing', identity: null }),
      none,
    )
    expect(row.references).toEqual([
      {
        to: 'create',
        column: 0,
        attributeId: 'a-company',
        key: 'o-companies|domain:acme.com',
        name: 'Acme',
        objectId: 'o-companies',
        creator: 'resolveEntity',
        createName: 'Acme',
        identity: { domain: 'acme.com' },
        patch: { 'c-description': 'Builds things.' },
      },
    ])
  })

  it('attaches to the record holding the key, whatever the name cell says', () => {
    const byKey = new Map([
      [
        'a-company',
        new Map([['domain:acme.com', { entityId: 'e-1', name: 'Acme Inc' }]]),
      ],
    ])
    const row = withReferences(
      read(cells),
      columns,
      lookupOf({ status: 'missing', identity: null }),
      { byKey, keyed: new Map() },
    )
    expect(row.patch['a-company']).toBe('e-1')
    expect(row.references.at(0)).toMatchObject({
      to: 'record',
      entityId: 'e-1',
      fill: {
        identity: { domain: 'acme.com' },
        patch: { 'c-description': 'Builds things.' },
      },
    })
  })

  it('takes a name match only when it holds no other key of that kind', () => {
    const byName: ReferenceOutcome = {
      status: 'found',
      entityId: 'e-2',
      name: 'Acme',
      byName: true,
    }
    const blank = withReferences(read(cells), columns, lookupOf(byName), none)
    expect(blank.references.at(0)).toMatchObject({
      to: 'record',
      entityId: 'e-2',
    })
    const other = withReferences(read(cells), columns, lookupOf(byName), {
      byKey: new Map(),
      keyed: new Map([['e-2', new Set(['domain' as const])]]),
    })
    expect(other.references.at(0)).toMatchObject({ to: 'create' })
  })

  it('names the record a refused related cell belongs to', () => {
    const row = withReferences(
      read(['Acme', 'not a site', '']),
      columns,
      lookupOf({ status: 'missing', identity: null }),
      none,
    )
    expect(row.skippedCells).toEqual([
      expect.objectContaining({ column: 1, record: 'Company' }),
    ])
    const why = whyOf(
      {
        verdict: 'create',
        creator: 'dealBirth',
        name: 'Acme',
        patch: {},
        identity: {},
        errors: [],
        skippedCells: row.skippedCells,
      },
      ['Company', 'Website', 'About'],
    )
    expect(why).toMatch(/^Company › Website "not a site" skipped/)
  })

  it('skips the fields of a row whose reference is blank, naming why', () => {
    const row = withReferences(
      read(['', 'https://acme.com', 'Builds things.']),
      columns,
      lookupOf({ status: 'missing', identity: null }),
      none,
    )
    expect(row.skippedCells.map((c) => [c.column, c.reason])).toEqual([
      [1, 'no company on this row'],
      [2, 'no company on this row'],
    ])
  })
})

describe('the head', () => {
  const counts: PlanCounts = {
    create: 2141 + 2098 + 1290,
    referenceCreates: 2098 + 1290,
    attach: 0,
    noLand: 0,
    collide: 0,
    merged: 0,
    skip: 0,
    cellsSkipped: 0,
    total: 2141,
  }

  it('counts each object, an attach only where there is one', () => {
    expect(
      verdictSentence(counts, {
        plural: 'Deals',
        related: [
          { plural: 'Companies', create: 2098, attach: 43 },
          { plural: 'People', create: 1290, attach: 0 },
        ],
      }),
    ).toBe(
      '2,141 deals create · 2,098 companies create · 43 attach · 1,290 people create.',
    )
  })

  it('reads as before with no reference making records', () => {
    expect(verdictSentence(counts, { plural: 'Deals', related: [] })).toBe(
      '5,529 create · 0 attach.',
    )
  })
})
