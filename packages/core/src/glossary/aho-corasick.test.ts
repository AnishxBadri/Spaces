import { describe, expect, it } from 'vitest'
import { buildAutomaton, findMatches } from './aho-corasick'
import type { Pattern } from './aho-corasick'

const find = (patterns: Array<Pattern>, text: string) =>
  findMatches(buildAutomaton(patterns), text)

const P = {
  stage: { id: 't-stage', text: 'stage' },
  space: { id: 't-space', text: 'space' },
  ism: { id: 't-ism', text: 'in-space manufacturing' },
  llo: { id: 't-orbit', text: 'LEO' },
  lowEarth: { id: 't-orbit', text: 'low earth orbit' },
}

describe('findMatches', () => {
  it('finds a term and reports offsets into the original string', () => {
    const m = find([P.stage], 'The stage gate is next.')
    expect(m).toHaveLength(1)
    expect(m[0]).toMatchObject({ id: 't-stage', start: 4, end: 9 })
    expect('The stage gate is next.'.slice(m[0].start, m[0].end)).toBe('stage')
  })

  it('is case-insensitive but returns the text as written', () => {
    const m = find([P.stage], 'STAGE gate')
    expect(m[0].matched).toBe('STAGE')
    expect(m[0].id).toBe('t-stage')
  })

  it('never matches inside a longer word', () => {
    expect(find([P.stage], 'backstage pass')).toHaveLength(0)
    expect(find([P.stage], 'staged rollout')).toHaveLength(0)
    // Documented consequence of strict boundaries: plurals are missed.
    expect(find([P.stage], 'three stages')).toHaveLength(0)
  })

  it('prefers the longest term when two overlap', () => {
    const m = find([P.space, P.ism], 'We like in-space manufacturing a lot.')
    expect(m).toHaveLength(1)
    expect(m[0].id).toBe('t-ism')
    expect(m[0].matched).toBe('in-space manufacturing')
  })

  it('still matches the shorter term where the longer one does not apply', () => {
    const m = find([P.space, P.ism], 'in-space manufacturing needs space.')
    expect(m.map((x) => x.id)).toEqual(['t-ism', 't-space'])
  })

  it('maps aliases onto the same term id', () => {
    const m = find([P.llo, P.lowEarth], 'LEO and low earth orbit are the same.')
    expect(m.map((x) => x.id)).toEqual(['t-orbit', 't-orbit'])
    expect(m.map((x) => x.matched)).toEqual(['LEO', 'low earth orbit'])
  })

  it('returns matches in document order, non-overlapping', () => {
    const text = 'stage, then space, then stage again'
    const m = find([P.stage, P.space], text)
    expect(m.map((x) => x.start)).toEqual([
      text.indexOf('stage'),
      text.indexOf('space'),
      text.lastIndexOf('stage'),
    ])
  })

  it('treats hyphens as boundaries', () => {
    const m = find([P.space], 'in-space')
    expect(m).toHaveLength(1)
    expect(m[0].start).toBe(3)
  })

  it('handles an empty term set and empty input without throwing', () => {
    expect(find([], 'anything at all')).toEqual([])
    expect(find([P.stage], '')).toEqual([])
    expect(find([{ id: 'x', text: '   ' }], 'blank pattern')).toEqual([])
  })

  it('finds a term at the very start and very end', () => {
    expect(find([P.stage], 'stage')).toHaveLength(1)
    expect(find([P.stage], 'the stage')[0].end).toBe(9)
  })

  it('finds overlapping-suffix patterns via failure links', () => {
    // "her" is a suffix of "usher" — the classic case that fails without
    // inherited outputs on the failure link.
    const m = find(
      [
        { id: 'a', text: 'usher' },
        { id: 'b', text: 'her' },
      ],
      'usher and her',
    )
    expect(m.map((x) => x.id)).toEqual(['a', 'b'])
  })
})

// A small seeded generator so the property cases are the same on every run.
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const isWord = (ch: string | undefined) =>
  ch !== undefined && /[\p{L}\p{N}_]/u.test(ch)

/** Case-insensitive whole-word scan per pattern, then leftmost-longest. ASCII only. */
function reference(patterns: Array<Pattern>, haystack: string) {
  const lower = haystack.toLowerCase()
  const raw: Array<{ start: number; end: number; id: string }> = []
  for (const p of patterns) {
    const text = p.text.trim().toLowerCase()
    if (!text) continue
    for (
      let i = lower.indexOf(text);
      i !== -1;
      i = lower.indexOf(text, i + 1)
    ) {
      const end = i + text.length
      if (isWord(lower[i - 1]) || isWord(lower[end])) continue
      raw.push({ start: i, end, id: p.id })
    }
  }
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: typeof raw = []
  let consumedTo = 0
  for (const m of raw) {
    if (m.start < consumedTo) continue
    kept.push(m)
    consumedTo = m.end
  }
  return kept.map((m) => ({ ...m, matched: haystack.slice(m.start, m.end) }))
}

describe('findMatches offsets', () => {
  it('indexes the original string after a character whose lowercase is longer', () => {
    const text = 'İstanbul stage gate'
    const m = find([{ id: 't', text: 'stage' }], text)
    expect(m).toEqual([{ start: 9, end: 14, id: 't', matched: 'stage' }])
  })

  it('matches a term spelled with İ, in any case, at its own offsets', () => {
    const m = find([{ id: 'i', text: 'İstanbul' }], 'see İSTANBUL now')
    expect(m).toEqual([{ start: 4, end: 12, id: 'i', matched: 'İSTANBUL' }])
  })

  it('matches a term holding an astral character', () => {
    const m = find([{ id: 'r', text: 'go 🚀 now' }], 'we go 🚀 now.')
    expect(m).toEqual([{ start: 3, end: 12, id: 'r', matched: 'go 🚀 now' }])
  })

  it('matches a word ending in sigma across case, either way round', () => {
    expect(find([{ id: 'g', text: 'οδος' }], 'ο ΟΔΟΣ.')).toEqual([
      { start: 2, end: 6, id: 'g', matched: 'ΟΔΟΣ' },
    ])
    expect(find([{ id: 'g', text: 'ΟΔΟΣ' }], 'οδος')).toEqual([
      { start: 0, end: 4, id: 'g', matched: 'οδος' },
    ])
  })

  it('an empty or blank pattern adds nothing', () => {
    expect(buildAutomaton([{ id: 'x', text: '  ' }]).empty).toBe(true)
  })

  const patterns: Array<Pattern> = [
    { id: 'p-stage', text: 'stage' },
    { id: 'p-gate', text: 'stage gate' },
    { id: 'p-ab', text: 'ab' },
    { id: 'p-a', text: 'a' },
    { id: 'p-strasse', text: 'straße' },
  ]
  const lowered = new Map<string, Array<string>>()
  for (const p of patterns) {
    lowered.set(p.id, [...(lowered.get(p.id) ?? []), p.text.toLowerCase()])
  }

  it('every match slices to its text, matches a pattern, and sits on word boundaries', () => {
    const alphabet = [
      'a',
      'b',
      'A',
      'B',
      's',
      'S',
      't',
      'a',
      'g',
      'e',
      'G',
      'E',
      'r',
      'ß',
      ' ',
      ' ',
      ',',
      '-',
      '.',
      'İ',
      'ẞ',
      '😀',
      'stage',
      'STAGE',
      'stage gate',
      'STRAẞE',
      'straße',
      'ab',
    ]
    const rand = mulberry32(20261227)
    let checked = 0
    for (let run = 0; run < 500; run++) {
      const len = Math.floor(rand() * 12)
      let haystack = ''
      for (let i = 0; i < len; i++) {
        haystack += alphabet[Math.floor(rand() * alphabet.length)]
      }
      const m = find(patterns, haystack)
      for (let k = 0; k < m.length; k++) {
        const hit = m[k]
        expect(haystack.slice(hit.start, hit.end)).toBe(hit.matched)
        expect(lowered.get(hit.id)).toContain(hit.matched.toLowerCase())
        expect(isWord(haystack[hit.start - 1])).toBe(false)
        expect(isWord(haystack[hit.end])).toBe(false)
        if (k > 0) expect(hit.start).toBeGreaterThanOrEqual(m[k - 1].end)
        checked++
      }
    }
    // Guard against a generator that never produces a match.
    expect(checked).toBeGreaterThan(100)
  })

  it('equals a simple reference on ASCII haystacks', () => {
    const alphabet = [
      'a',
      'b',
      'A',
      'B',
      ' ',
      '-',
      'stage',
      'STAGE',
      ' gate',
      'x',
    ]
    const ascii = patterns.filter((p) => p.id !== 'p-strasse')
    const rand = mulberry32(7)
    for (let run = 0; run < 500; run++) {
      const len = Math.floor(rand() * 10)
      let haystack = ''
      for (let i = 0; i < len; i++) {
        haystack += alphabet[Math.floor(rand() * alphabet.length)]
      }
      expect(find(ascii, haystack)).toEqual(reference(ascii, haystack))
    }
  })
})
