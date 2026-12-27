import { describe, expect, it } from 'vitest'
import { storableText } from './storable-text'

const HIGH = '\uD83D'
const LOW = '\uDE00'
const NUL = '\u0000'

/** Every string of length 0..max over the alphabet. */
const allStrings = (
  alphabet: ReadonlyArray<string>,
  max: number,
): Array<string> => {
  const out: Array<string> = ['']
  let layer: Array<string> = ['']
  for (let n = 1; n <= max; n++) {
    layer = layer.flatMap((prefix) => alphabet.map((c) => prefix + c))
    out.push(...layer)
  }
  return out
}

/**
 * Well-formed UTF-16, checked without the code under test:
 * `encodeURIComponent` throws on a lone surrogate.
 */
const isWellFormed = (s: string): boolean => {
  try {
    encodeURIComponent(s)
    return true
  } catch {
    return false
  }
}

/** The reference: walk code points, keep what is neither a lone surrogate nor NUL. */
const reference = (s: string): string => {
  let kept = ''
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) continue
    kept += ch
  }
  return kept
}

describe('storableText', () => {
  it('keeps a well-formed string byte-for-byte', () => {
    const text = 'Q3 closed — ahead of plan 😀 ✓ 日本'
    expect(storableText(text)).toBe(text)
  })

  it('drops the half emoji a cut preview ends on', () => {
    const cut = ('x'.repeat(79) + '😀').slice(0, 80)
    expect(storableText(cut)).toBe('x'.repeat(79))
  })

  it('drops a lone low surrogate and a NUL, keeping the pair beside them', () => {
    expect(storableText(`${LOW}a${NUL}😀b${HIGH}`)).toBe('a😀b')
  })

  it('drops a reversed pair: low then high is two lone halves', () => {
    expect(storableText(`${LOW}${HIGH}`)).toBe('')
  })

  const all = allStrings(['a', HIGH, LOW, NUL], 4)

  it('covers every string of length 0..4 over the alphabet', () => {
    expect(all).toHaveLength(1 + 4 + 16 + 64 + 256)
  })

  it('returns well-formed text with no NUL, for every small string', () => {
    for (const s of all) {
      const out = storableText(s)
      expect(isWellFormed(out), JSON.stringify(s)).toBe(true)
      expect(out.includes(NUL), JSON.stringify(s)).toBe(false)
    }
  })

  it('leaves already storable text unchanged, for every small string', () => {
    for (const s of all) {
      if (isWellFormed(s) && !s.includes(NUL))
        expect(storableText(s), JSON.stringify(s)).toBe(s)
    }
  })

  it('is idempotent, for every small string', () => {
    for (const s of all) {
      const once = storableText(s)
      expect(storableText(once), JSON.stringify(s)).toBe(once)
    }
  })

  it('equals the code-point reference, for every small string', () => {
    for (const s of all) {
      expect(storableText(s), JSON.stringify(s)).toBe(reference(s))
    }
  })
})
