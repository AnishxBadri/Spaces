import { truncate } from '@spaces/core/context/render'

/**
 * The note a connecting assistant is handed with `initialize`: what Spaces
 * is, the fund's mandate head, the map of its spaces, and how to work. Pure,
 * so its text is tested without a database; the server reads the inputs.
 */

/** The whole note's ceiling, in characters. */
export const INSTRUCTIONS_MAX = 3000
/** The map's share, folded by `spaceOutline` as `list_spaces` folds it. */
export const INSTRUCTIONS_MAP_BUDGET = 1200
export const INSTRUCTIONS_MAP_DEPTH = 2
const MANDATE_MAX = 300

const ABOUT = [
  'Spaces is this fund’s deal-management system: it holds records — companies, people, deals and any custom object the fund defines — with their notes, documents, tasks and history.',
  'A space is one market on the fund’s own map of the markets it tracks; spaces nest as a tree from broad markets down to narrow ones.',
  'A record is filed in as many spaces as it belongs to, so one company can sit in several markets at once.',
].join(' ')

/** One rule and the tools it names; it is sent with the ones the token has. */
type Rule = {
  tools: ReadonlyArray<string>
  /** The sentence, given the named tools the token has; null drops the rule. */
  text: (has: (name: string) => boolean) => string | null
}

const anyOf = (names: ReadonlyArray<string>) => names.join(' or ')

// A task and a note are cheap and easy to delete, so a token writes them at
// once; everything else waits for a person, and memory is only ever offered.
const DIRECT_WRITES = ['create_task', 'write_note']
const PROPOSALS = ['propose_suggestion', 'propose_memory']

const RULES: ReadonlyArray<Rule> = [
  {
    tools: ['list_spaces', 'search_records'],
    text: (has) => {
      const start = ['list_spaces', 'search_records'].filter(has)
      return start.length === 0 ? null : `Start from ${anyOf(start)}.`
    },
  },
  {
    tools: ['get_context'],
    text: (has) =>
      has('get_context')
        ? 'Read one record with get_context; it is ranked, trimmed and cited.'
        : null,
  },
  {
    tools: ['query_records', 'portfolio_summary', 'holding_detail'],
    text: (has) => {
      const counts = has('query_records') ? ['query_records'] : []
      const money = ['portfolio_summary', 'holding_detail'].filter(has)
      const from = [
        ...counts,
        ...(money.length === 0
          ? []
          : [`the portfolio tools (${money.join(', ')})`]),
      ]
      return from.length === 0
        ? null
        : `Counts and money come from ${from.join(' and ')}, never from an estimate.`
    },
  },
  {
    tools: [],
    text: () => 'Pass a name wherever an id is asked for.',
  },
  {
    tools: DIRECT_WRITES,
    text: (has) => {
      const task = has('create_task')
      const note = has('write_note')
      const owner = 'born visible to this token’s owner alone, who shares it'
      if (task && note)
        return `A task (create_task) and a note (write_note) are written at once; a note is ${owner}.`
      if (task) return 'A task (create_task) is written at once.'
      if (note) return `A note (write_note) is written at once; it is ${owner}.`
      return null
    },
  },
  {
    tools: PROPOSALS,
    text: (has) => {
      // "other" only when there is a direct write for it to be other than.
      const changes = DIRECT_WRITES.some(has)
        ? 'Every other change is proposed with propose_suggestion and waits'
        : 'Changes are proposed with propose_suggestion and wait'
      const parts = [
        ...(has('propose_suggestion')
          ? [
              `${changes} for a person in Review; none of it is written until they accept.`,
            ]
          : []),
        ...(has('propose_memory')
          ? ['Memory is offered with propose_memory, never written.']
          : []),
      ]
      return parts.length === 0
        ? null
        : `${parts.join(' ')} Say so to the user.`
    },
  },
  {
    tools: [],
    text: (has) =>
      [...DIRECT_WRITES, ...PROPOSALS].some(has)
        ? null
        : 'This token reads only: it writes nothing and proposes nothing.',
  },
  {
    tools: [],
    text: () => 'Cite the refs a tool returned.',
  },
]

/** Every tool name a rule may print, so a test can hold the note to the table. */
export const NAMED_TOOLS: ReadonlyArray<string> = [
  ...new Set(RULES.flatMap((r) => r.tools)),
]

/**
 * The note, at most `INSTRUCTIONS_MAX` characters.
 * - `mandateHead` is the head line alone, null when unreadable or unset.
 * - `outline` is the brief `spaceOutline`, null for a workspace with none.
 * - `tools` is the table this token is listed; a rule names no other tool.
 * If the parts still pass the ceiling, the map goes first: `list_spaces`
 * reads it on demand.
 */
export function serverInstructions(input: {
  mandateHead: string | null
  outline: string | null
  tools: ReadonlyArray<string>
}): string {
  const has = (name: string) => input.tools.includes(name)
  const rules = RULES.flatMap((r) => {
    const line = r.text(has)
    return line === null ? [] : [`- ${line}`]
  })
  const fund =
    input.mandateHead === null || input.mandateHead.trim() === ''
      ? null
      : `The fund’s mandate: ${truncate(input.mandateHead.trim(), MANDATE_MAX)}`
  const map =
    input.outline === null || input.outline.trim() === ''
      ? null
      : `The map: the top-level spaces and the level under them, each with the companies filed in it and below it.\n${input.outline}`
  const work = `How to work:\n${rules.join('\n')}`
  const join = (parts: ReadonlyArray<string | null>) =>
    parts.filter((p) => p !== null).join('\n\n')
  const full = join([ABOUT, fund, map, work])
  if (full.length <= INSTRUCTIONS_MAX) return full
  return truncate(join([ABOUT, fund, work]), INSTRUCTIONS_MAX)
}
