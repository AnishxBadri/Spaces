import { describe, expect, it } from 'vitest'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { decision, decisionJsonSchema, readDecision } from './decision'

/**
 * The answer schema a decision generates, held over random option lists:
 * every option is accepted and any other value is refused, by the JSON
 * schema the model is sent and by the reader that takes its answer.
 */

/** A small seeded generator, so a failing list replays from its seed. */
function rng(seed: number) {
  let s = seed >>> 0
  return (n: number) => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (((t ^ (t >>> 14)) >>> 0) % n) | 0
  }
}

const ALPHABET = ['a', 'B', ' ', '-', 'é', '0', '9', '_', 'ü', '·', 'Z', '"']

function aString(pick: (n: number) => number): string {
  const length = pick(7)
  return Array.from({ length }, () => ALPHABET[pick(ALPHABET.length)]).join('')
}

function options(pick: (n: number) => number): Array<string> {
  const out = new Set<string>()
  const want = 1 + pick(8)
  while (out.size < want) out.add(aString(pick))
  return [...out]
}

/** Values that are not among `opts`: near misses first, then other types. */
function others(
  opts: ReadonlyArray<string>,
  pick: (n: number) => number,
): Array<unknown> {
  const near = opts.flatMap((o) => [
    o.toUpperCase(),
    o.toLowerCase(),
    ` ${o}`,
    `${o} `,
    `${o}x`,
    o.slice(1),
  ])
  const random = Array.from({ length: 20 }, () => aString(pick))
  return [
    ...[...near, ...random].filter((v) => !opts.includes(v)),
    1,
    0,
    true,
    null,
    [opts.at(0)],
    { pick: opts.at(0) },
  ]
}

/**
 * The subset of JSON Schema the generator emits, validated: type, enum,
 * properties, required, additionalProperties, items, min/max and the
 * item counts.
 */
function valid(schema: JsonSchema, value: unknown): boolean {
  const t = schema.type
  if (t === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return false
    const props = schema.properties ?? {}
    for (const key of schema.required ?? [])
      if (!Object.hasOwn(value, key)) return false
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(props, key)) {
        if (schema.additionalProperties === false) return false
      } else if (!valid(props[key], v)) return false
    }
    return true
  }
  if (t === 'array') {
    if (!Array.isArray(value)) return false
    if (schema.minItems !== undefined && value.length < schema.minItems)
      return false
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      return false
    const items = schema.items
    return items === undefined || value.every((v) => valid(items, v))
  }
  if (t === 'string') {
    if (typeof value !== 'string') return false
    return schema.enum === undefined || schema.enum.includes(value)
  }
  if (t === 'boolean') return typeof value === 'boolean'
  if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false
    if (t === 'integer' && !Number.isInteger(value)) return false
    if (schema.minimum !== undefined && value < schema.minimum) return false
    if (schema.maximum !== undefined && value > schema.maximum) return false
    return true
  }
  return false
}

const SEEDS = 200

describe('a decision’s answer schema admits its options and nothing else', () => {
  it('one of', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = rng(seed)
      const opts = options(pick)
      const shape = decision.oneOf(opts)
      for (const withReason of [false, true]) {
        const json = decisionJsonSchema(shape, withReason)
        const reason = withReason ? { reason: 'r' } : {}
        for (const o of opts) {
          const answer = { pick: o, confidence: 0.5, ...reason }
          expect(valid(json, answer), `seed ${String(seed)}: ${o}`).toBe(true)
          expect(readDecision(shape, answer, withReason).answer).toEqual({
            pick: o,
            confidence: 0.5,
          })
        }
        for (const v of others(opts, pick)) {
          const answer = { pick: v, ...reason }
          expect(
            valid(json, answer),
            `seed ${String(seed)}: ${String(v)}`,
          ).toBe(false)
          expect(readDecision(shape, answer, withReason).answer).toBeNull()
        }
      }
    }
  })

  it('any of, up to its ceiling', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = rng(seed)
      const opts = options(pick)
      const max = 1 + pick(opts.length)
      const shape = decision.anyOf(opts, { max })
      const json = decisionJsonSchema(shape, false)
      const all = opts.slice(0, max).map((o) => ({ pick: o }))
      expect(valid(json, { picks: all })).toBe(true)
      expect(readDecision(shape, { picks: all }, false).answer).toEqual(all)
      expect(valid(json, { picks: [] })).toBe(true)
      for (const v of others(opts, pick)) {
        const answer = { picks: [{ pick: v }] }
        expect(valid(json, answer), `seed ${String(seed)}: ${String(v)}`).toBe(
          false,
        )
        expect(readDecision(shape, answer, false).answer).toEqual([])
      }
      // Past the ceiling: the schema refuses it, the reader keeps the first.
      const over = [...opts, ...opts]
        .slice(0, max + 1)
        .map((o) => ({ pick: o }))
      expect(valid(json, { picks: over })).toBe(false)
      expect(readDecision(shape, { picks: over }, false).answer).toHaveLength(
        Math.min(max, opts.length),
      )
    }
  })

  it('one of for each numbered item', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = rng(seed)
      const opts = options(pick)
      const count = 1 + pick(5)
      const shape = decision.each(count, decision.oneOf(opts))
      const json = decisionJsonSchema(shape, false)
      const answers = Array.from({ length: count }, (_, i) => ({
        n: i + 1,
        pick: opts[i % opts.length],
      }))
      expect(valid(json, { answers })).toBe(true)
      expect(readDecision(shape, { answers }, false).answer).toEqual(answers)
      for (const v of others(opts, pick)) {
        const answer = { answers: [{ n: 1, pick: v }] }
        expect(valid(json, answer)).toBe(false)
        expect(readDecision(shape, answer, false).answer).toEqual([])
      }
      for (const n of [0, count + 1, 1.5]) {
        const answer = { answers: [{ n, pick: opts[0] }] }
        expect(valid(json, answer)).toBe(false)
        expect(readDecision(shape, answer, false).answer).toEqual([])
      }
    }
  })

  it('yes or no, and a score from 0 to 1', () => {
    const yesNo = decisionJsonSchema(decision.yesNo, false)
    const score = decisionJsonSchema(decision.score, false)
    for (const b of [true, false]) {
      expect(valid(yesNo, { pick: b })).toBe(true)
      expect(readDecision(decision.yesNo, { pick: b }, false).answer).toEqual({
        pick: b,
      })
    }
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = rng(seed)
      const inside = pick(1001) / 1000
      expect(valid(score, { pick: inside })).toBe(true)
      expect(
        readDecision(decision.score, { pick: inside }, false).answer,
      ).toEqual({ pick: inside })
      const outside = [1 + (1 + pick(1000)) / 1000, -(1 + pick(1000)) / 1000]
      for (const v of [...outside, 'yes', null, Number.NaN, Infinity]) {
        expect(valid(score, { pick: v })).toBe(false)
        expect(
          readDecision(decision.score, { pick: v }, false).answer,
        ).toBeNull()
        expect(valid(yesNo, { pick: v })).toBe(false)
        expect(
          readDecision(decision.yesNo, { pick: v }, false).answer,
        ).toBeNull()
      }
    }
  })
})

describe('the reading', () => {
  it('says why each answer was left out, in the order given', () => {
    const shape = decision.anyOf(['a', 'b', 'c'], { max: 2 })
    expect(
      readDecision(
        shape,
        {
          picks: [
            { pick: 'z' },
            { pick: 'a', confidence: 0.9 },
            { pick: 'a' },
            { pick: 'b' },
            { pick: 'c' },
          ],
        },
        false,
      ),
    ).toEqual({
      readable: true,
      answer: [{ pick: 'a', confidence: 0.9 }, { pick: 'b' }],
      dropped: [
        { value: 'z', why: 'off-list' },
        { value: 'a', why: 'repeat' },
        { value: 'c', why: 'past-max' },
      ],
    })
  })

  it('keeps the reason apart from the pick, and only when asked for', () => {
    const shape = decision.oneOf(['a'])
    const answer = { pick: 'a', reason: '  Because.  ' }
    expect(readDecision(shape, answer, true).reason).toBe('Because.')
    expect(readDecision(shape, answer, false)).not.toHaveProperty('reason')
    expect(
      readDecision(shape, { pick: 'a', reason: ' ' }, true),
    ).not.toHaveProperty('reason')
    expect(decisionJsonSchema(shape, true).required).toEqual(['pick', 'reason'])
    expect(decisionJsonSchema(shape, false).properties).not.toHaveProperty(
      'reason',
    )
  })

  it('an answer of the wrong type is unreadable, not a pick', () => {
    const shape = decision.anyOf(['a'], { max: 3 })
    for (const output of [
      undefined,
      null,
      [],
      'a',
      { picks: [{ pick: 1 }] },
      { picks: [{ pick: 'a', confidence: 2 }] },
      { picks: [{ pick: 'a' }], reason: 1 },
    ])
      expect(readDecision(shape, output, true)).toEqual({
        readable: false,
        answer: [],
        dropped: [],
      })
  })
})
