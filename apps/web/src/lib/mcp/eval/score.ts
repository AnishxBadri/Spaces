import type { EvalQuestion } from './shape'

/**
 * The eval's scorer: literal checks on an answer's text, and the lines the
 * runner prints. Pure, so a canned transcript proves it without a model.
 */

type Fact = EvalQuestion['facts'][number]

/**
 * Lower case, one kind of quote, dash and space, and no thousands commas,
 * so "Co-founder & CTO" matches "co‑founder & cto" and "1,200" matches "1200".
 */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ')
}

const WORD = /[\p{L}\p{N}]/u

/**
 * Whether `text` says `literal` as a whole: not inside a longer word or
 * number, so "2" is not found in "2026" and "Submer" not in "Submersible".
 */
export function says(text: string, literal: string): boolean {
  const hay = normalize(text)
  const needle = normalize(literal).trim()
  if (needle === '') return false
  for (
    let at = hay.indexOf(needle);
    at !== -1;
    at = hay.indexOf(needle, at + 1)
  ) {
    const before = hay.slice(0, at).at(-1)
    const after = hay.at(at + needle.length)
    const opensOnWord = WORD.test(needle.at(0) ?? '')
    const closesOnWord = WORD.test(needle.at(-1) ?? '')
    if (opensOnWord && before !== undefined && WORD.test(before)) continue
    if (closesOnWord && after !== undefined && WORD.test(after)) continue
    return true
  }
  return false
}

const spellings = (fact: Fact): ReadonlyArray<string> =>
  typeof fact === 'string' ? [fact] : fact

/** A fact as a failure line names it: its spellings, slash-separated. */
export const factLabel = (fact: Fact): string => spellings(fact).join(' / ')

export type Score = {
  pass: boolean
  /** Facts the answer did not contain, as `factLabel` names them. */
  missing: ReadonlyArray<string>
  /** Forbidden things the answer said. */
  said: ReadonlyArray<string>
}

/** Every fact present and nothing forbidden said is a pass. */
export function scoreAnswer(
  question: Pick<EvalQuestion, 'facts' | 'forbidden'>,
  answer: string,
): Score {
  const missing = question.facts
    .filter((fact) => !spellings(fact).some((s) => says(answer, s)))
    .map(factLabel)
  const said = (question.forbidden ?? []).filter((f) => says(answer, f))
  return { pass: missing.length === 0 && said.length === 0, missing, said }
}

/** One question's result, as the runner prints and stores it. */
export type Outcome =
  | {
      verdict: 'pass' | 'fail'
      n: number
      question: string
      /** Every tool call in order, by name, refusals included. */
      tools: ReadonlyArray<string>
      /** Characters of tool output the model was handed. */
      chars: number
      score: Score
    }
  | { verdict: 'skip'; n: number; question: string; reason: string }
  | { verdict: 'error'; n: number; question: string; reason: string }

const VERDICT = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP', error: 'ERR ' }

/** One line per question: verdict, number, the question, then what it did. */
export function outcomeLine(o: Outcome): string {
  const head = `${VERDICT[o.verdict]} ${String(o.n).padStart(2)}  ${o.question}`
  if (o.verdict === 'skip' || o.verdict === 'error')
    return `${head}  — ${o.reason}`
  const tools = o.tools.length === 0 ? 'no tools' : o.tools.join(', ')
  const why = [
    ...o.score.missing.map((m) => `missing "${m}"`),
    ...o.score.said.map((s) => `said "${s}"`),
  ]
  return [
    head,
    `  — ${tools}; read ${String(o.chars)} chars`,
    ...(why.length === 0 ? [] : [`; ${why.join(', ')}`]),
  ].join('')
}

/** The total: passes out of the questions run, and what was skipped. */
export function totalLine(outcomes: ReadonlyArray<Outcome>): string {
  const count = (v: Outcome['verdict']) =>
    outcomes.filter((o) => o.verdict === v).length
  const run = outcomes.length - count('skip')
  return `Score: ${String(count('pass'))}/${String(run)} passed · ${String(count('fail'))} failed · ${String(count('error'))} errored · ${String(count('skip'))} skipped`
}
