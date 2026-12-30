import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * A decision is asked through `decideProgram` alone: no other module sends
 * `completeProgram('classify', …)`, so no caller builds its own answer
 * schema for that lane. A call whose lane is not a literal names why it can
 * never be a classify call with an app-built schema.
 */

const SRC = fileURLToPath(new URL('../..', import.meta.url))

/** Calls whose lane is a variable, and why each is not an app's decision. */
const NOT_A_LITERAL: Record<string, string> = {
  // The settings Test call: a fixed probe with no schema, on any lane.
  'lib/ai/providers/test-call.ts': 'no schema',
  // A creation: its lane is narrowed off classify before the call.
  'lib/ai/attribute-run.ts': 'creation only',
}

function sources(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return sources(path)
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : []
  })
}

/** Each `completeProgram(` call's first argument, as written. */
function lanesCalled(text: string): Array<string> {
  return [...text.matchAll(/\bcompleteProgram\(\s*([^,]*),/g)].map((m) =>
    m[1].trim(),
  )
}

describe('only decideProgram asks the classify lane with a schema', () => {
  it('holds over every source module', () => {
    const offenders: Array<string> = []
    let seen = 0
    for (const path of sources(SRC)) {
      const file = relative(SRC, path)
      if (file === 'lib/ai/decide.ts' || file === 'lib/ai/complete.ts') continue
      for (const lane of lanesCalled(readFileSync(path, 'utf8'))) {
        seen += 1
        const literal = /^'([a-z]+)'$/.exec(lane)
        if (literal === null) {
          if (!Object.hasOwn(NOT_A_LITERAL, file))
            offenders.push(`${file}: completeProgram(${lane}, …)`)
        } else if (literal[1] === 'classify')
          offenders.push(`${file}: completeProgram('classify', …)`)
      }
    }
    // The scan found the calls it is meant to hold, not nothing.
    expect(seen).toBeGreaterThan(5)
    expect(offenders).toEqual([])
  })

  it('the scan reads a call as the rule means it', () => {
    expect(
      lanesCalled(
        "completeProgram('classify', [], s, o)\ncompleteProgram(\n  lane,\n x)",
      ),
    ).toEqual(["'classify'", 'lane'])
  })
})
