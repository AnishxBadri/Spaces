import { describe, expect, it } from 'vitest'
import { outcomeLine, says, scoreAnswer, totalLine } from './score'
import type { Outcome } from './score'

/** The scorer on canned answers: no model, no database. */

const question = {
  facts: ['Submer', 'LiquidStack', ['2', 'two']],
  forbidden: ['Iceotope'],
}

describe('the scorer', () => {
  it('passes an answer with every fact and nothing forbidden', () => {
    expect(
      scoreAnswer(
        question,
        'Two companies are filed in Immersion cooling: Submer and LiquidStack.',
      ),
    ).toEqual({ pass: true, missing: [], said: [] })
  })

  it('fails an answer missing a fact, naming it with its spellings', () => {
    expect(
      scoreAnswer(question, 'Submer is the one in Immersion cooling.'),
    ).toEqual({ pass: false, missing: ['LiquidStack', '2 / two'], said: [] })
  })

  it('fails an answer that says a forbidden thing, even with every fact', () => {
    expect(
      scoreAnswer(
        question,
        'Two: Submer and LiquidStack, and Iceotope sits nearby.',
      ),
    ).toEqual({ pass: false, missing: [], said: ['Iceotope'] })
  })

  it('reads a literal as a whole word or number, in any case and typography', () => {
    expect(says('Founded in 2026.', '2')).toBe(false)
    expect(says('A submersible pump.', 'Submer')).toBe(false)
    expect(says('It is at SERIES B.', 'series b')).toBe(true)
    expect(says('Ana is co‑founder & CTO', 'Co-founder & CTO')).toBe(true)
    expect(says('They invested $1,200 so far', '1200')).toBe(true)
    expect(
      says('Nothing changes until it is accepted in Review.', 'Review'),
    ).toBe(true)
  })

  it('prints a line per question and the total', () => {
    const outcomes: Array<Outcome> = [
      {
        verdict: 'pass',
        n: 1,
        question: 'Where is LiquidStack based?',
        tools: ['get_record'],
        chars: 1640,
        score: { pass: true, missing: [], said: [] },
      },
      {
        verdict: 'fail',
        n: 2,
        question: 'Which companies are in Immersion cooling?',
        tools: ['list_spaces', 'query_records'],
        chars: 2035,
        score: { pass: false, missing: ['LiquidStack'], said: ['Iceotope'] },
      },
      {
        verdict: 'skip',
        n: 3,
        question: 'What is due?',
        reason: 'the server lists no list_tasks',
      },
    ]
    expect(outcomes.map(outcomeLine)).toEqual([
      'PASS  1  Where is LiquidStack based?  — get_record; read 1640 chars',
      'FAIL  2  Which companies are in Immersion cooling?  — list_spaces, query_records; read 2035 chars; missing "LiquidStack", said "Iceotope"',
      'SKIP  3  What is due?  — the server lists no list_tasks',
    ])
    expect(totalLine(outcomes)).toBe(
      'Score: 1/2 passed · 1 failed · 0 errored · 1 skipped',
    )
  })
})
