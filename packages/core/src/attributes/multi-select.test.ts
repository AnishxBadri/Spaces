import { describe, expect, it } from 'vitest'
import { decodeValue, valueValidator } from './registry'
import type { AttributeDef } from './registry'

/**
 * A multi-select value is stored as its distinct option ids, first
 * occurrence kept, so a record never shows one chip twice.
 */

const def: Pick<AttributeDef, 'type' | 'options'> = {
  type: 'multi_select',
  options: {
    options: [
      { id: 'seed', label: 'Seed' },
      { id: 'series_a', label: 'Series A' },
      { id: 'angel', label: 'Angel', archived: true },
    ],
  },
}

const decode = (value: unknown, held?: unknown) =>
  decodeValue(valueValidator(def, held), value)

const stored = (value: unknown, held?: unknown) => {
  const parsed = decode(value, held)
  if (!parsed.success) throw new Error(parsed.message)
  return parsed.data
}

describe('multi_select values, de-duplicated', () => {
  it('keeps one of a repeated option', () => {
    expect(stored(['seed', 'seed'])).toEqual(['seed'])
  })

  it('keeps the first occurrence and the order otherwise', () => {
    expect(stored(['seed', 'series_a', 'seed'])).toEqual(['seed', 'series_a'])
    expect(stored(['series_a', 'seed', 'series_a'])).toEqual([
      'series_a',
      'seed',
    ])
  })

  it('leaves an empty list empty', () => {
    expect(stored([])).toEqual([])
  })

  it('still refuses an unknown option, repeated or not', () => {
    expect(decode(['seed', 'ipo']).success).toBe(false)
    expect(decode(['ipo', 'ipo']).success).toBe(false)
  })

  it('keeps a held archived option once when it is sent twice', () => {
    expect(stored(['angel', 'seed', 'angel'], ['angel'])).toEqual([
      'angel',
      'seed',
    ])
    expect(decode(['angel', 'angel']).success).toBe(false)
  })

  it('caps the list as sent, before de-duplication', () => {
    expect(decode(Array.from({ length: 50 }, () => 'seed')).success).toBe(true)
    expect(decode(Array.from({ length: 51 }, () => 'seed')).success).toBe(false)
  })
})

/** Every list of length 0..4 over the three ids, `angel` held so all decode. */
const ALPHABET = ['seed', 'series_a', 'angel']
const lists = (max: number): Array<Array<string>> => {
  const out: Array<Array<string>> = [[]]
  let layer: Array<Array<string>> = [[]]
  for (let n = 1; n <= max; n++) {
    layer = layer.flatMap((l) => ALPHABET.map((id) => [...l, id]))
    out.push(...layer)
  }
  return out
}

/** The reference: drop any id already seen, scanning left to right. */
const firstOccurrences = (ids: ReadonlyArray<string>) =>
  ids.filter((id, i) => ids.indexOf(id) === i)

describe('multi_select de-duplication, over every short list', () => {
  const all = lists(4)
  const held = ['angel']

  it('enumerates 121 lists', () => {
    expect(all).toHaveLength(1 + 3 + 9 + 27 + 81)
  })

  it('never stores a duplicate', () => {
    for (const input of all) {
      const out = stored(input, held)
      expect(Array.isArray(out) && new Set(out).size === out.length).toBe(true)
    }
  })

  it('keeps exactly the members it was given', () => {
    for (const input of all) {
      const out = stored(input, held)
      expect(Array.isArray(out) && new Set(out)).toEqual(new Set(input))
    }
  })

  it('changes nothing on a second decode', () => {
    for (const input of all) {
      const once = stored(input, held)
      expect(stored(once, held)).toEqual(once)
    }
  })

  it('matches the first-occurrence reference', () => {
    for (const input of all) {
      expect(stored(input, held)).toEqual(firstOccurrences(input))
    }
  })
})
