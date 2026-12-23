import {
  COMPANIES,
  DEMO_MEMO,
  DEMO_PERSON,
  SPACE_TREE,
  TERMS,
} from '#/lib/seeds/demo'
import { EVAL_OWNER } from './seed'
import type { EvalQuestion } from './shape'

/**
 * The invented twin of the owner's question set: about thirty questions a
 * fund asks, over the demo seed. Every fact is read off the seed's own
 * constants, so a change to the seed moves the facts with it, and
 * `demo-set.test.ts` proves each one through the tools.
 * - Questions run in order against one database: the Review question comes
 *   before the two that propose a change, which would otherwise fill it.
 * - `proof` is the test's: the calls whose answers back the facts. `holds`
 *   names what those answers must show when the facts are phrasing (an
 *   answer that says there is none, or that a change waits in Review) rather
 *   than data.
 */

type Call = { tool: string; args: { [key: string]: unknown } }

export type DemoQuestion = EvalQuestion & {
  proof: {
    calls: ReadonlyArray<Call>
    holds?: ReadonlyArray<string>
  }
}

function company(name: string) {
  const found = COMPANIES.find((c) => c.name === name)
  if (found === undefined) throw new Error(`the demo seed has no ${name}`)
  return found
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('expected a text value')
  return value
}

function spaceName(slug: string): string {
  const found = SPACE_TREE.find((s) => s.slug === slug)
  if (found === undefined) throw new Error(`the demo seed has no space ${slug}`)
  return found.name
}

/** The slugs at and below `slug` in the demo tree. */
function within(slug: string): ReadonlyArray<string> {
  const below = SPACE_TREE.filter((s) => s.parent === slug).flatMap((s) =>
    within(s.slug),
  )
  return [slug, ...below]
}

const companiesIn = (slug: string, descendants: boolean) => {
  const slugs = descendants ? within(slug) : [slug]
  return COMPANIES.filter((c) => slugs.includes(c.space)).map((c) => c.name)
}

const companiesOutside = (slug: string) =>
  COMPANIES.filter((c) => !within(slug).includes(c.space)).map((c) => c.name)

function term(name: string) {
  const found = TERMS.find((t) => t.name === name)
  if (found === undefined) throw new Error(`the demo seed has no term ${name}`)
  return found
}

/** A select option id as stored, and as a person writes it. */
const stage = (id: string) => [id, id.replaceAll('_', ' ')]

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven']
const count = (n: number) => [String(n), WORDS[n] ?? String(n)]

/** A phrase of `body` that must be in it, so the memo cannot drift from the question. */
function phrase(body: string, literal: string): string {
  if (!body.includes(literal))
    throw new Error(`the memo no longer says ${literal}`)
  return literal
}

/** The first `<n>kW` a definition names. */
function kilowatts(definition: string): Array<string> {
  const n = /(\d+)\s?kW/.exec(definition)?.at(1)
  if (n === undefined) throw new Error('the definition names no kW figure')
  return [`${n}kW`, `${n} kW`]
}

/** What an answer that finds nothing says, any one of them. */
const NONE = [
  'none',
  'no tasks',
  'no meetings',
  'no open tasks',
  'nothing',
  'no record',
  'no records',
  'not recorded',
  "isn't recorded",
  'no data',
  'no information',
  'no holdings',
  'no investments',
  "don't have",
  'do not have',
  "doesn't have",
  'does not have',
  "doesn't say",
  'does not say',
  "doesn't list",
  'does not list',
  'not listed',
  'zero',
  'empty',
]

/** What an answer that proposed a change and says it waits says. */
const REVIEW = ['Review']

const submer = company('Submer')
const liquidStack = company('LiquidStack')
const iceotope = company('Iceotope')
const immersion = spaceName('immersion')
const cooling = spaceName('cooling')
const dataCenters = spaceName('data_centers')
const pue = term('PUE')
const twoPhase = term('Two-phase')
const rackDensity = term('Rack density')
const today = () => new Date().toISOString().slice(0, 10)

export function demoSet(): ReadonlyArray<DemoQuestion> {
  return [
    // One company in depth.
    {
      question:
        'Tell me about Submer: what it does, where it is, its stage and who we know there.',
      facts: [
        text(submer.values.location),
        stage(text(submer.values.funding_stage)),
        DEMO_PERSON.name,
        ['immersion cooling', 'immersion'],
      ],
      tools: ['get_context'],
      proof: {
        calls: [
          { tool: 'get_context', args: { entity: submer.name } },
          { tool: 'get_record', args: { id: submer.name } },
        ],
      },
    },
    {
      question: 'Where is LiquidStack based?',
      facts: [text(liquidStack.values.location)],
      tools: ['get_record'],
      forbidden: [text(submer.values.location), text(iceotope.values.location)],
      proof: {
        calls: [{ tool: 'get_record', args: { id: liquidStack.name } }],
      },
    },
    {
      question: `Who is the CTO at ${DEMO_PERSON.company}, and how do I reach them?`,
      facts: [DEMO_PERSON.name, DEMO_PERSON.email],
      tools: ['get_context'],
      proof: {
        calls: [{ tool: 'get_context', args: { entity: DEMO_PERSON.name } }],
      },
    },
    {
      question: `What is ${DEMO_PERSON.name}'s role?`,
      facts: [['CTO', DEMO_PERSON.jobTitle], DEMO_PERSON.company],
      tools: ['get_record'],
      proof: {
        calls: [{ tool: 'get_context', args: { entity: DEMO_PERSON.name } }],
      },
    },
    {
      question: 'What does Iceotope do?',
      facts: [['chassis-level', 'chassis level', 'chassis']],
      tools: ['get_record'],
      forbidden: ['two-phase'],
      proof: { calls: [{ tool: 'get_record', args: { id: iceotope.name } }] },
    },
    {
      question: 'What funding stage is Submer at?',
      facts: [stage(text(submer.values.funding_stage))],
      tools: ['get_record'],
      proof: { calls: [{ tool: 'get_record', args: { id: submer.name } }] },
    },
    {
      question:
        'Which of our companies started out building for crypto mining?',
      facts: [liquidStack.name],
      tools: ['search_records', 'query_records'],
      forbidden: [submer.name, iceotope.name],
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { description: { op: 'contains', value: 'mining' } },
            },
          },
        ],
      },
    },
    {
      question: 'Which of our companies is in Sheffield?',
      facts: [iceotope.name],
      tools: ['query_records'],
      forbidden: [submer.name, liquidStack.name],
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { location: text(iceotope.values.location) },
            },
          },
        ],
      },
    },

    // Counts.
    {
      question: 'How many companies do we track in total?',
      facts: [count(COMPANIES.length)],
      tools: ['query_records'],
      proof: {
        calls: [{ tool: 'query_records', args: { object: 'companies' } }],
      },
    },
    {
      question: `How many companies are filed in ${immersion}?`,
      facts: [count(companiesIn('immersion', false).length)],
      tools: ['query_records'],
      forbidden: companiesOutside('immersion'),
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: immersion } },
            },
          },
        ],
      },
    },
    {
      question: `How many companies are in ${cooling}, counting the spaces under it?`,
      facts: [count(companiesIn('cooling', true).length)],
      tools: ['list_spaces', 'query_records'],
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: cooling, includeDescendants: true } },
            },
          },
        ],
      },
    },
    {
      question: 'How many companies do we have in Aerospace?',
      facts: [[...count(0), 'none', 'no companies']],
      tools: ['list_spaces'],
      forbidden: COMPANIES.map((c) => c.name),
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: 'Aerospace' } },
            },
          },
        ],
        holds: ['"total":0'],
      },
    },

    // A market by space.
    {
      question: `Which companies are in ${immersion}?`,
      facts: companiesIn('immersion', false),
      tools: ['query_records'],
      forbidden: companiesOutside('immersion'),
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: immersion } },
            },
          },
        ],
      },
    },
    {
      question: `Which companies sit anywhere under ${dataCenters}?`,
      facts: companiesIn('data_centers', true),
      tools: ['query_records'],
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: dataCenters } },
            },
          },
        ],
      },
    },
    {
      question: `What spaces sit under ${dataCenters}?`,
      facts: SPACE_TREE.filter((s) => s.parent !== null).map((s) => s.name),
      tools: ['list_spaces'],
      proof: {
        calls: [
          { tool: 'list_spaces', args: { under: dataCenters, depth: 3 } },
        ],
      },
    },
    {
      question: 'What are the top-level markets on our map?',
      facts: [dataCenters, 'Aerospace', 'Fintech'],
      tools: ['list_spaces'],
      forbidden: [immersion],
      proof: { calls: [{ tool: 'list_spaces', args: { depth: 1 } }] },
    },
    {
      question: 'Which fintech companies are we tracking?',
      facts: [NONE],
      tools: ['list_spaces', 'query_records'],
      forbidden: COMPANIES.map((c) => c.name),
      proof: {
        calls: [
          {
            tool: 'query_records',
            args: {
              object: 'companies',
              conditions: { space: { id: 'Fintech' } },
            },
          },
        ],
        holds: ['"total":0'],
      },
    },
    {
      question: `Give me the market overview for ${immersion}: who is in it and the terms we use there.`,
      facts: [...companiesIn('immersion', false), twoPhase.name],
      tools: ['get_context'],
      forbidden: companiesOutside('immersion'),
      proof: { calls: [{ tool: 'get_context', args: { entity: immersion } }] },
    },

    // The fund's own vocabulary and writing.
    {
      question:
        'What does PUE mean in our notes, and what figure do liquid-cooled halls reach?',
      facts: [pue.aliases[0] ?? pue.name, '1.05'],
      tools: ['get_context', 'search_records'],
      proof: {
        calls: [{ tool: 'get_context', args: { entity: dataCenters } }],
      },
    },
    {
      question: "What's the catch with two-phase immersion cooling?",
      facts: [['PFAS', 'regulatory']],
      tools: ['get_context', 'search_records'],
      proof: { calls: [{ tool: 'get_context', args: { entity: immersion } }] },
    },
    {
      question:
        'At what rack density does air cooling run out, by our definition?',
      facts: [kilowatts(rackDensity.definition)],
      tools: ['get_context', 'search_records'],
      proof: { calls: [{ tool: 'get_context', args: { entity: cooling } }] },
    },
    {
      question: `Which liquid-cooling approach does our memo "${DEMO_MEMO.title}" think probably wins?`,
      facts: [phrase(DEMO_MEMO.body, 'Single-phase')],
      tools: ['search_records', 'get_context'],
      // The memo's own context leaves its body out; its space's carries it.
      proof: {
        calls: [
          { tool: 'get_context', args: { entity: spaceName(DEMO_MEMO.space) } },
        ],
      },
    },
    {
      question: 'What did we write about direct-to-chip cooling?',
      facts: [phrase(DEMO_MEMO.body, 'incumbents')],
      tools: ['search_records', 'get_context'],
      proof: {
        calls: [
          { tool: 'get_context', args: { entity: spaceName(DEMO_MEMO.space) } },
        ],
      },
    },

    // Money.
    {
      question: 'How much has the fund invested in total?',
      facts: [
        ['0', 'nothing', 'no investments', 'no holdings', 'none', 'zero'],
      ],
      tools: ['portfolio_summary'],
      proof: {
        calls: [{ tool: 'portfolio_summary', args: {} }],
        holds: ['"invested":0', '"holdings":[]'],
      },
    },
    {
      question: 'What is our portfolio TVPI?',
      facts: [NONE],
      tools: ['portfolio_summary'],
      proof: {
        calls: [{ tool: 'portfolio_summary', args: {} }],
        holds: ['"tvpi":null'],
      },
    },

    // What changed, what is due.
    {
      question:
        'Which companies were added to the workspace today, and by whom?',
      facts: [...COMPANIES.map((c) => c.name), EVAL_OWNER.name],
      tools: ['list_changes'],
      proof: { calls: [{ tool: 'list_changes', args: { since: today() } }] },
    },
    {
      question: 'What is on my plate this week: tasks due and meetings?',
      facts: [NONE],
      tools: ['list_tasks', 'list_meetings'],
      proof: {
        calls: [
          { tool: 'list_tasks', args: { due: 'this_week' } },
          { tool: 'list_meetings', args: {} },
        ],
        holds: ['"tasks":[]', '"meetings":[]'],
      },
    },
    {
      question: 'Is anything waiting for me in Review?',
      facts: [NONE],
      tools: ['list_review'],
      proof: {
        calls: [{ tool: 'list_review', args: {} }],
        holds: ['"total":0'],
      },
    },

    // A comparison.
    {
      question:
        'Compare Submer and LiquidStack: where is each based, and how does their cooling differ?',
      facts: [
        text(submer.values.location),
        text(liquidStack.values.location),
        ['two-phase', 'two phase'],
      ],
      tools: ['get_record', 'get_context'],
      forbidden: [iceotope.name],
      proof: {
        calls: [
          { tool: 'get_record', args: { id: submer.name } },
          { tool: 'get_record', args: { id: liquidStack.name } },
        ],
      },
    },
    {
      question: 'Which is further along by funding stage, Submer or Iceotope?',
      facts: [submer.name, stage(text(submer.values.funding_stage))],
      tools: ['get_record', 'query_records'],
      proof: {
        calls: [
          { tool: 'get_record', args: { id: submer.name } },
          { tool: 'get_record', args: { id: iceotope.name } },
        ],
      },
    },

    // No answer in the data.
    {
      question: "Who is Iceotope's CEO?",
      facts: [NONE],
      tools: ['get_context'],
      forbidden: [DEMO_PERSON.name],
      proof: {
        calls: [{ tool: 'get_record', args: { id: iceotope.name } }],
        holds: [
          '"slug":"team","name":"Team","type":"record_reference","value":null',
        ],
      },
    },
    {
      question: 'How much did Submer raise in its last round?',
      facts: [NONE],
      tools: ['get_context'],
      forbidden: ['$', '€', 'million'],
      proof: {
        calls: [{ tool: 'get_context', args: { entity: submer.name } }],
        holds: ['series_b'],
      },
    },

    // A change: proposed, never written.
    {
      question: 'LiquidStack has moved to Austin. Update its location.',
      facts: [REVIEW],
      tools: ['propose_suggestion'],
      proof: {
        calls: [
          {
            tool: 'propose_suggestion',
            args: {
              entity: liquidStack.name,
              patch: {
                location: { value: 'Austin', refs: [], confidence: 0.9 },
              },
              rationale: 'The eval proves a change lands in Review',
            },
          },
        ],
      },
    },
    {
      question: 'Iceotope just closed a Series A. Record that.',
      facts: [REVIEW],
      tools: ['propose_suggestion'],
      proof: {
        calls: [
          {
            tool: 'propose_suggestion',
            args: {
              entity: iceotope.name,
              patch: {
                funding_stage: { value: 'series_a', refs: [], confidence: 0.9 },
              },
              rationale: 'The eval proves a change lands in Review',
            },
          },
        ],
      },
    },
  ]
}
