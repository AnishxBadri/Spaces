import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The worker's half of apps/web's `decide-only` rule: no job sends
 * `completeProgram('classify', …)` with a schema of its own; a decision goes
 * through `decideProgram`. A call whose lane is not a literal names why.
 */

const SRC = fileURLToPath(new URL('.', import.meta.url))

const NOT_A_LITERAL: Record<string, string> = {
  // A plugin's own model call through its port: the plugin, not the app,
  // chose the lane and wrote the schema.
  'plugins/model-call.ts': 'a plugin port',
}

function sources(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return sources(path)
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : []
  })
}

describe('no worker job asks the classify lane with its own schema', () => {
  it('holds over every source module', () => {
    const offenders: Array<string> = []
    let seen = 0
    for (const path of sources(SRC)) {
      const file = relative(SRC, path)
      const text = readFileSync(path, 'utf8')
      for (const m of text.matchAll(/\bcompleteProgram\(\s*([^,]*),/g)) {
        seen += 1
        const lane = m[1].trim()
        const literal = /^'([a-z]+)'$/.exec(lane)
        if (literal === null) {
          if (!Object.hasOwn(NOT_A_LITERAL, file))
            offenders.push(`${file}: completeProgram(${lane}, …)`)
        } else if (literal[1] === 'classify')
          offenders.push(`${file}: completeProgram('classify', …)`)
      }
    }
    expect(seen).toBeGreaterThan(0)
    expect(offenders).toEqual([])
  })
})
