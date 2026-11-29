import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Every failure class in `lib` carries a message, so a failure never reads
 * as an empty string on screen or in the log. Read from the source, so a new
 * class without one fails here by name.
 * - The one exception is the void flow's refusals: their message is empty on
 *   purpose, and the dialog says `ledgerVoidMessage`'s sentence instead.
 */

const LIB = new URL('.', import.meta.url).pathname

const VOID_FLOW = [
  'portfolio/reverse.ts AlreadyReversed',
  'portfolio/reverse.ts CannotReverseReversal',
  'portfolio/reverse.ts LedgerBatchEmpty',
  'portfolio/reverse.ts LedgerEventNotFound',
]

function sources(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

/** The text from `open` to its matching close, both included. */
function balanced(source: string, open: number): string {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' }
  const stack: Array<string> = []
  let quote: string | null = null
  for (let i = open; i < source.length; i++) {
    const c = source.charAt(i)
    if (quote !== null) {
      if (c === '\\') i++
      else if (c === quote) quote = null
    } else if (c === "'" || c === '"' || c === '`') quote = c
    else if (c in pairs) stack.push(pairs[c])
    else if (c === stack.at(-1)) {
      stack.pop()
      if (stack.length === 0) return source.slice(open, i + 1)
    }
  }
  return source.slice(open)
}

/** Every tagged failure class, with whether it says a non-empty message. */
function failureClasses(): Array<{ where: string; hasMessage: boolean }> {
  const header = /class (\w+) extends (?:Schema|Data)\.TaggedError<\w+>\(\)\(/g
  return sources(LIB).flatMap((path) => {
    const source = readFileSync(path, 'utf8')
    return [...source.matchAll(header)].map((m) => {
      const args = balanced(source, m.index + m[0].length - 1)
      const after = m.index + m[0].length - 1 + args.length
      const body = balanced(source, source.indexOf('{', after))
      const said =
        /\bmessage\s*:/.test(args) || /\boverride message\b/.test(body)
      const empty = /\bmessage[^=\n]*=\s*(''|""|``)/.test(body)
      return {
        where: `${relative(LIB, path)} ${m[1]}`,
        hasMessage: said && !empty,
      }
    })
  })
}

describe('failure classes', () => {
  it('each carry a message, the void flow’s refusals aside', () => {
    const classes = failureClasses()
    expect(classes.length).toBeGreaterThan(100)
    const silent = classes.filter((c) => !c.hasMessage).map((c) => c.where)
    expect(silent.sort()).toEqual(VOID_FLOW)
  })

  it('are never built with an empty message', () => {
    const built = sources(LIB).filter((path) =>
      /new \w+\(\{[^}]*\bmessage:\s*(''|""|``)/.test(
        readFileSync(path, 'utf8'),
      ),
    )
    expect(built.map((path) => relative(LIB, path))).toEqual([])
  })
})
