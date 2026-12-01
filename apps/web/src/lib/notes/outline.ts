import type { Json } from '@spaces/core/json'

/** One heading of a note, as its margin number and its outline read it. */
export type NoteHeading = {
  /** The block's id, which the editor prints as `data-id` on its element. */
  id: string
  level: number
  /** The heading's words, mentions by their names. */
  text: string
  /** 1, 2, 3… in the order the headings stand in the note. */
  number: number
}

type JsonObject = { [key: string]: Json }

const isObject = (v: Json | undefined): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** A block's inline content as plain words: text runs, links, mentions. */
function inlineText(content: Json | undefined): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(inlineText).join('')
  if (!isObject(content)) return ''
  if (content.type === 'text')
    return typeof content.text === 'string' ? content.text : ''
  if (content.type === 'mention')
    return isObject(content.props) && typeof content.props.label === 'string'
      ? content.props.label
      : ''
  return inlineText(content.content)
}

/**
 * Every heading in a note's body, nested ones included, numbered in reading
 * order. Derived from the document each time, never stored, so the numbers
 * follow as headings are added, removed and moved.
 */
export function noteHeadings(body: ReadonlyArray<Json>): Array<NoteHeading> {
  const out: Array<NoteHeading> = []
  const walk = (blocks: Json | undefined) => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      if (!isObject(block)) continue
      if (block.type === 'heading' && typeof block.id === 'string')
        out.push({
          id: block.id,
          level:
            isObject(block.props) && typeof block.props.level === 'number'
              ? block.props.level
              : 1,
          text: inlineText(block.content).trim(),
          number: out.length + 1,
        })
      walk(block.children)
    }
  }
  walk([...body])
  return out
}

/** Whether two heading lists read the same, so a keystroke re-renders nothing. */
export function sameHeadings(
  a: ReadonlyArray<NoteHeading>,
  b: ReadonlyArray<NoteHeading>,
): boolean {
  return (
    a.length === b.length &&
    a.every((h, i) => {
      const o = b[i]
      return h.id === o.id && h.level === o.level && h.text === o.text
    })
  )
}
