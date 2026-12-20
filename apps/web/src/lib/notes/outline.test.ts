import { describe, expect, it } from 'vitest'
import { noteBodyFromMarkdown } from '@spaces/core/notes/markdown-blocks'
import { noteHeadings } from './outline'

/**
 * A note written from text (Ask, a suggestion, a meeting brief, a note with
 * text and no document) opens with its Outline and heading numbers before
 * any edit has saved a document.
 */
describe('noteHeadings of a document converted from markdown', () => {
  it('has one entry per heading', () => {
    const { bodyJson } = noteBodyFromMarkdown(
      ['## Traction', '', 'Two pilots signed.', '', '### Risks', ''].join('\n'),
    )
    expect(
      noteHeadings(bodyJson).map(({ level, text, number }) => ({
        level,
        text,
        number,
      })),
    ).toEqual([
      { level: 2, text: 'Traction', number: 1 },
      { level: 3, text: 'Risks', number: 2 },
    ])
  })
})
