import { describe, expect, it } from 'vitest'
import { notePreview } from './excerpt'

describe('notePreview', () => {
  it('reads a heading, a bullet, a link and bold as their words', () => {
    expect(
      notePreview(
        '### Call notes\n\nWho was on: **Priya**\n\n* See [the deck](https://x.io)',
        140,
      ),
    ).toBe('Call notes Who was on: Priya See the deck')
  })

  it("cuts at the caller's length", () => {
    expect(notePreview('# Call notes\n\n* This is a call note', 12)).toBe(
      'Call notes T',
    )
  })

  it('reads an escaped mark as it was typed', () => {
    expect(notePreview('2\\*3, snake\\_case and \\[x\\]', 140)).toBe(
      '2*3, snake_case and [x]',
    )
  })

  it('keeps an underscore inside a word and drops one around emphasis', () => {
    expect(notePreview('dd_pack is _due_', 140)).toBe('dd_pack is due')
  })
})
