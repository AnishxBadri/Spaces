import { describe, expect, it } from 'vitest'
import type { AttributeOptions } from '@spaces/core/attributes/registry'
import {
  relationTabColumns,
  relationTabSort,
} from '#/lib/records/relation-columns'

/**
 * Which columns a relationship tab shows: the target registry as
 * `listRegistry` gives it, in position order.
 */

const row = (slug: string, options: AttributeOptions = {}) => ({
  slug,
  options,
})
const slugs = (defs: ReadonlyArray<{ slug: string }>) => defs.map((d) => d.slug)

const PERSON = [
  row('phone'),
  row('job_title'),
  // The owner half of a company's Team.
  row('companies', { targetKind: 'company', multi: true }),
  row('emails', { identityKey: 'email', multi: true }),
  row('linkedin'),
  row('location'),
]

describe('relationTabColumns', () => {
  it('shows four columns at most: the name, two of the list and Last contact', () => {
    const { attributes, lastContact } = relationTabColumns(
      'person',
      PERSON,
      null,
    )
    // The name and Last contact are the tab's own; two attributes between.
    expect(slugs(attributes)).toEqual(['emails', 'phone'])
    expect(lastContact).toBe(true)
  })

  it('leaves the relationship’s other half out', () => {
    const team = relationTabColumns('person', PERSON.slice(1), 'companies')
    expect(slugs(team.attributes)).toEqual(['emails', 'job_title'])
  })

  it('takes a third attribute for an object without Last contact', () => {
    const { attributes, lastContact } = relationTabColumns(
      'custom',
      [row('stage'), row('owner'), row('fund'), row('notes')],
      'owner',
    )
    expect(lastContact).toBe(false)
    expect(slugs(attributes)).toEqual(['stage', 'fund', 'notes'])
  })

  it('follows the deals list’s lead columns', () => {
    const { attributes } = relationTabColumns(
      'deal',
      [row('company'), row('value'), row('close_date'), row('stage')],
      'company',
    )
    expect(slugs(attributes)).toEqual(['stage', 'value'])
  })
})

describe('relationTabSort', () => {
  it('opens on Last contact where it shows, else the name A to Z', () => {
    expect(relationTabSort('company')).toEqual([
      { id: 'stat:last_contact', desc: true },
    ])
    expect(relationTabSort('custom')).toEqual([{ id: 'name', desc: false }])
  })
})
