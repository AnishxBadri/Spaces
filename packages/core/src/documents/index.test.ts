import { describe, expect, it } from 'vitest'

import {
  DOCUMENT_KINDS,
  DOCUMENT_KIND_LABELS,
  guessDocumentKind,
  KIND_RULES,
} from './index'

/**
 * `document_kind` has no `memo` (it would collide with `note.kind = 'memo'`),
 * so an investment memo PDF guesses `other`; the edge to the note it was
 * exported from is what says it is a memo.
 *
 * The second half is the invariant behind that: the guesser is total. It
 * cannot return a string outside the list, whatever the filename, or the
 * insert fails at the database rather than at the call site.
 */
describe('guessDocumentKind', () => {
  it('files an exported memo as other — the kind is gone, the edge carries it', () => {
    expect(guessDocumentKind('Ohmium investment memo.pdf')).toBe('other')
  })

  it('does not read "memo" as a kind under any spelling', () => {
    for (const name of [
      'memo.pdf',
      'IC-memo-frostbyte.docx',
      'Q3 memo (final).pdf',
      'memorandum of understanding.pdf',
    ]) {
      expect(guessDocumentKind(name)).toBe('other')
    }
  })

  const CASES: ReadonlyArray<readonly [string, string]> = [
    ['Vayu Orbital seed deck.pdf', 'deck'],
    ['frostbyte-pitch-2026.pptx', 'deck'],
    ['Series A Deck v4.key', 'deck'],
    ['ohmium cap table.xlsx', 'cap_table'],
    ['captable-post-seed.csv', 'cap_table'],
    ['DD checklist.docx', 'dd'],
    ['technical diligence notes.md', 'dd'],
    ['data room index.pdf', 'dd'],
    ['SAFE - Frostbyte.pdf', 'legal'],
    ['term_sheet_signed.pdf', 'legal'],
    ['mutual NDA.pdf', 'legal'],
    ['subscription agreement.pdf', 'legal'],
    ['Ohmium investment memo.pdf', 'other'],
    ['photo-of-whiteboard.jpg', 'other'],
  ]

  it.each(CASES)('%s → %s', (filename, kind) => {
    expect(guessDocumentKind(filename)).toBe(kind)
  })

  it.each([
    ['Nimbus_Deck.pdf', 'deck'],
    ['Nimbus_Deck_v2.pdf', 'deck'],
    ['Nimbus-Deck.pdf', 'deck'],
    ['Nimbus_NDA.pdf', 'legal'],
    ['Nimbus_SAFE_signed.pdf', 'legal'],
    ['Nimbus_SHA_v3.pdf', 'legal'],
    ['Nimbus_DD_checklist.xlsx', 'dd'],
  ])('reads a token between underscores: %s → %s', (name, kind) => {
    expect(guessDocumentKind(name)).toBe(kind)
  })

  it.each([
    'Decking plan.pdf',
    'address.pdf',
    'Shanghai.pdf',
    'Marsha.pdf',
    'safety.pdf',
    'Uganda.pdf',
    // Non-ASCII letters bind too, not only a–z.
    'Åsha.pdf',
  ])('does not read a token inside a longer word: %s', (name) => {
    expect(guessDocumentKind(name)).toBe('other')
  })

  it.each([
    'deck2.pdf',
    'Nimbus Deck2024.pdf',
    '3dd render.png',
    'sha256.txt',
    'sha1sum.txt',
    // An Arabic-Indic digit binds like an ASCII one.
    'Nimbus_deck\u0663.pdf',
    // The last path segment of a clipped download link.
    '3b2dd4e1-7c1a-4f0e-9dd1-0c2b5e6f7a8b',
    '9f1dd2c0' + 'a7sha3e1'.repeat(7),
  ])('digits bind, so an id or hash guesses nothing: %s', (name) => {
    expect(guessDocumentKind(name)).toBe('other')
  })

  /** Deterministic 32-bit generator (mulberry32), so every run sees the same ids. */
  function seeded(seed: number): () => number {
    let a = seed
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return (t ^ (t >>> 14)) >>> 0
    }
  }

  it('no UUID- or hex-shaped id guesses a kind, with or without an extension', () => {
    const next = seeded(20240601)
    const hex = (n: number): string =>
      Array.from({ length: n }, () => (next() % 16).toString(16)).join('')
    let withDd = 0
    for (let i = 0; i < 3000; i++) {
      const uuid = `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`
      for (const id of [uuid, hex(64), hex(40)]) {
        if (id.includes('dd')) withDd++
        expect(guessDocumentKind(id), id).toBe('other')
        expect(guessDocumentKind(`${id}.pdf`), id).toBe('other')
      }
    }
    // The sample really exercises the case: many ids contain `dd`.
    expect(withDd).toBeGreaterThan(1000)
  })

  const WORDS = KIND_RULES.flatMap(({ kind, words }) =>
    words.map((word) => [kind, word] as const),
  )

  it('every whole word is lower-case letters, so it can match a lower-cased name', () => {
    for (const [, word] of WORDS) expect(word).toMatch(/^[a-z]+$/)
  })

  const SEPARATORS = ['_', '-', ' ', '.', '(', ')']
  const cases = (word: string): ReadonlyArray<string> => [
    word,
    word.toUpperCase(),
    word.charAt(0).toUpperCase() + word.slice(1),
  ]

  it('every whole-word token is found between any separator, in any case', () => {
    expect(WORDS.length).toBeGreaterThanOrEqual(5)
    for (const [kind, word] of WORDS) {
      for (const sep of SEPARATORS) {
        for (const spelled of cases(word)) {
          const name = `Nimbus${sep}${spelled}${sep}final.pdf`
          expect(guessDocumentKind(name), name).toBe(kind)
        }
      }
    }
  })

  it('no whole-word token is found with a letter or digit on either side', () => {
    for (const [, word] of WORDS) {
      for (const spelled of cases(word)) {
        for (const name of [
          `Nimbusx${spelled}y.pdf`,
          `Nimbus_x${spelled}.pdf`,
          `Nimbus_${spelled}y.pdf`,
          `Nimbus_1${spelled}.pdf`,
          `Nimbus_${spelled}2.pdf`,
        ]) {
          expect(guessDocumentKind(name), name).toBe('other')
        }
      }
    }
  })

  it('a dozen real filenames each land on a member of DOCUMENT_KINDS', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(12)
    for (const [filename] of CASES) {
      const guess = guessDocumentKind(filename)
      expect(DOCUMENT_KINDS).toContain(guess)
    }
  })
})

describe('DOCUMENT_KINDS', () => {
  it('is the six the enum carries, memo dropped', () => {
    expect([...DOCUMENT_KINDS]).toEqual([
      'deck',
      'dd',
      'cap_table',
      'legal',
      'article',
      'other',
    ])
  })

  it('labels exactly the six — no orphan label survives the drop', () => {
    expect(Object.keys(DOCUMENT_KIND_LABELS).sort()).toEqual(
      [...DOCUMENT_KINDS].sort(),
    )
  })
})
