import { describe, expect, it } from 'vitest'
import { aliasesFromBox, aliasesToBox } from './alias-box'

/** The old box: shown joined with `, `, saved split at every comma. */
const oldSplit = (text: string) =>
  text
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)

/** A seeded generator (mulberry32), so every run sees the same cases. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = ['a', 'B', 'z', ' ', ',', '"', '"', ',', ' ', 'q']

function word(next: () => number, alphabet: ReadonlyArray<string>) {
  const len = Math.floor(next() * 12)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(next() * alphabet.length)]
  }
  return out
}

const CASES = 500

describe('the aliases box', () => {
  it('keeps a comma inside a quoted alias', () => {
    expect(aliasesFromBox('"Series A, extension", SAFE')).toEqual([
      'Series A, extension',
      'SAFE',
    ])
    expect(aliasesToBox(['Series A, extension', 'SAFE'])).toBe(
      '"Series A, extension", SAFE',
    )
  })

  it('round-trips an alias holding a comma, where the old split broke it in two', () => {
    const list = ['Series A, extension', 'SAFE']
    expect(oldSplit(list.join(', '))).toEqual(['Series A', 'extension', 'SAFE'])
    expect(aliasesFromBox(aliasesToBox(list))).toEqual(list)
  })

  it('reads a doubled quote inside quotes as one quote', () => {
    expect(aliasesFromBox('"the ""A"" round", B')).toEqual([
      'the "A" round',
      'B',
    ])
    expect(aliasesToBox(['the "A" round'])).toBe('"the ""A"" round"')
  })

  it('trims, drops empties, and leaves a plain list as it was', () => {
    expect(aliasesFromBox('  NOI , , cap rate,')).toEqual(['NOI', 'cap rate'])
    expect(aliasesToBox(['NOI', 'cap rate'])).toBe('NOI, cap rate')
    expect(aliasesFromBox('')).toEqual([])
    expect(aliasesToBox([])).toBe('')
  })

  it('reads a quote inside an alias as a literal character', () => {
    expect(aliasesFromBox('5" disk, SAFE')).toEqual(['5" disk', 'SAFE'])
    expect(aliasesFromBox('SAFE, the "A" round')).toEqual([
      'SAFE',
      'the "A" round',
    ])
  })

  it('keeps the text after a closing quote as part of the alias', () => {
    expect(aliasesFromBox('"Series A, ext" bis, SAFE')).toEqual([
      'Series A, ext bis',
      'SAFE',
    ])
  })

  it('keeps the text after an unbalanced quote', () => {
    expect(aliasesFromBox('SAFE, "Series A, ext')).toEqual([
      'SAFE',
      'Series A, ext',
    ])
  })

  it('quotes an alias with leading or trailing space, so the space survives', () => {
    expect(aliasesToBox([' pad '])).toBe('" pad "')
    expect(aliasesFromBox('" pad "')).toEqual([' pad '])
  })

  it('round-trips any list of non-empty aliases', () => {
    const next = rng(1)
    for (let i = 0; i < CASES; i++) {
      const list = Array.from({ length: Math.floor(next() * 5) }, () =>
        word(next, ALPHABET),
      ).filter((a) => a.length > 0)
      expect(aliasesFromBox(aliasesToBox(list))).toEqual(list)
    }
  })

  it('settles after one pass: normalising twice gives what once gives', () => {
    const next = rng(2)
    const normalise = (text: string) => aliasesToBox(aliasesFromBox(text))
    for (let i = 0; i < CASES; i++) {
      const text = word(next, ALPHABET) + word(next, ALPHABET)
      const once = normalise(text)
      expect(normalise(once)).toBe(once)
    }
  })

  it('reads text where no alias starts with a quote exactly as the old split did', () => {
    const next = rng(3)
    const noCommas = ALPHABET.filter((c) => c !== ',')
    for (let i = 0; i < CASES; i++) {
      // Fields may hold quotes anywhere but first: a leading one gets a letter.
      const text = Array.from({ length: Math.floor(next() * 5) }, () => {
        const field = word(next, noCommas)
        return field.trimStart().startsWith('"') ? `a${field}` : field
      }).join(',')
      expect(aliasesFromBox(text)).toEqual(oldSplit(text))
    }
  })
})
