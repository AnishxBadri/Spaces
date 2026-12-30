import { Effect, Schema } from 'effect'
import { db } from '@spaces/db'
import {
  Creator,
  StepFailed,
  Writer,
  chain,
  step,
} from '@spaces/core/chain/step'
import type { ChainDef } from '@spaces/core/chain/step'
import { truncate } from '@spaces/core/context/render'
import {
  PROPOSED_CRITERIA_MAX,
  proposedCriteria,
  proposedName,
} from '@spaces/core/ai/space-propose'
import { readFirst } from '@spaces/core/ai/decode'
import { proposeSpaceWith } from '@spaces/core/writes/suggestions/propose'
import { readCompanyMaterialProgram } from './place-chain'

/**
 * The proposal chain: a group of companies that fit nowhere, and the space
 * the map is missing for them, drafted as one `space_propose` card.
 * - `read` (fetch): each company's own material, as the chain's member
 *   reads it, a private note or document never, cut to its share.
 * - `draft` (create): one call on the writing lane drafts the space's name
 *   and its criteria line (280 characters at most). An answer in no shape
 *   to read, or criteria past the limit, fails the run: no card is made.
 * - `propose` (act): the card, through the one proposer, which names only
 *   the companies that still fit nowhere, in the order the group was handed
 *   in; an earlier proposal of the same group holds it back (`heldBack`).
 * The parent is not the model's: the caller hands in the root the group
 * scores nearest to, or none.
 */

export const PROPOSE_SPACE_CHAIN_NAME = 'Propose a space'

/** Each company's share of what the draft reads. */
export const PROPOSE_CHARS_PER_COMPANY = 1_500

const Company = Schema.Struct({ id: Schema.String, name: Schema.String })

const Parent = Schema.Struct({ spaceId: Schema.String, label: Schema.String })

export const ProposeSpaceInput = Schema.Struct({
  /** The group, most central first: the order examples are marked in. */
  companies: Schema.Array(Company),
  parent: Schema.NullOr(Parent),
})
export type ProposeSpaceInput = typeof ProposeSpaceInput.Type

const Passage = Schema.Struct({ ref: Schema.String, text: Schema.String })

const Read = Schema.Struct({
  ...ProposeSpaceInput.fields,
  material: Schema.Array(
    Schema.Struct({ id: Schema.String, passages: Schema.Array(Passage) }),
  ),
})
type Read = typeof Read.Type

const Drafted = Schema.Struct({
  ...ProposeSpaceInput.fields,
  name: Schema.String,
  criteria: Schema.String,
})
type Drafted = typeof Drafted.Type

export const ProposeSpaceOutput = Schema.Struct({
  outcome: Schema.Literals(['proposed', 'held', 'gone']),
  suggestionId: Schema.NullOr(Schema.String),
})
export type ProposeSpaceOutput = typeof ProposeSpaceOutput.Type

const readStep = step.fetch(
  'read',
  { input: ProposeSpaceInput, output: Read },
  (input) =>
    Effect.gen(function* () {
      const material: Array<Read['material'][number]> = []
      for (const c of input.companies) {
        const read = yield* readCompanyMaterialProgram(
          // The writing lane is asked on its normal route: a sensitive
          // passage never goes, wherever that route runs.
          { companyId: c.id, excludeSensitive: true },
          PROPOSE_CHARS_PER_COMPANY,
        )
        material.push({ id: c.id, passages: read.material })
      }
      const out: Read = { ...input, material }
      return out
    }),
)

const DRAFT_INSTRUCTIONS = [
  'The fund files every company it tracks in a tree of spaces: markets, sectors or themes. The companies below were read and fit none of its spaces. Draft the one new space they share.',
  `Answer with JSON only: {"name": "...", "criteria": "..."}. The name is a short market name, a few words. The criteria say in one or two plain sentences what belongs in the space, ${String(PROPOSED_CRITERIA_MAX)} characters at most, so that a later reader can tell whether another company belongs. Use only what the companies' material says.`,
].join('\n')

/** The question: the parent it would sit under, then each company and its material. */
function draftSubject(r: Read): string {
  const lines = [
    r.parent === null
      ? 'The new space would be a top-level space.'
      : `The new space would sit under: ${r.parent.label}`,
    '',
  ]
  for (const c of r.companies) {
    lines.push(`Company: ${c.name}`)
    const own = r.material.find((m) => m.id === c.id)?.passages ?? []
    if (own.length === 0) lines.push('  (nothing more is known of it)')
    for (const p of own) lines.push(`  ${truncate(p.text.trim(), 600)}`)
  }
  return lines.join('\n')
}

const UNREADABLE = 'The model drafted no space a card can be made from'

/** The JSON object in a model's answer, fenced or bare. */
function jsonIn(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    return parsed
  } catch {
    return null
  }
}

/** A draft read off the model's answer, or the sentence it is refused with. */
export function readDraft(
  answer: string,
): { name: string; criteria: string } | { refused: string } {
  const parsed = jsonIn(answer)
  if (parsed === null || typeof parsed !== 'object')
    return { refused: UNREADABLE }
  const name = readFirst(proposedName, Reflect.get(parsed, 'name'))
  const criteria = readFirst(proposedCriteria, Reflect.get(parsed, 'criteria'))
  if (!name.success) return { refused: UNREADABLE }
  if (!criteria.success)
    return {
      refused:
        typeof Reflect.get(parsed, 'criteria') === 'string'
          ? `The model drafted criteria past ${String(PROPOSED_CRITERIA_MAX)} characters`
          : UNREADABLE,
    }
  return { name: name.data, criteria: criteria.data }
}

const draftStep = step.create('draft', { input: Read, output: Drafted }, (r) =>
  Effect.gen(function* () {
    const creator = yield* Creator
    const subject = draftSubject(r)
    const answer = yield* creator.create(subject, {
      sensitivity: { sensitivity: 'normal' },
      budgetChars: DRAFT_INSTRUCTIONS.length + subject.length + 2,
      instructions: DRAFT_INSTRUCTIONS,
      maxOutputTokens: 400,
    })
    const draft = readDraft(answer)
    if ('refused' in draft)
      return yield* new StepFailed({ message: draft.refused })
    const out: Drafted = {
      companies: r.companies,
      parent: r.parent,
      ...draft,
    }
    return out
  }),
)

const proposeStep = step.act(
  'propose',
  { input: Drafted, output: ProposeSpaceOutput },
  (d) =>
    Effect.gen(function* () {
      const { actor } = yield* Writer
      const proposed = yield* Effect.tryPromise({
        try: () =>
          proposeSpaceWith(db, {
            payload: {
              name: d.name,
              criteria: d.criteria,
              parent: d.parent,
              companies: d.companies.map((c) => ({
                entityId: c.id,
                name: c.name,
              })),
            },
            runId: actor.via.runId,
            proposedBy: actor,
          }),
        catch: () => new StepFailed({ message: 'Could not open the card' }),
      })
      const out: ProposeSpaceOutput =
        proposed.outcome === 'proposed'
          ? { outcome: 'proposed', suggestionId: proposed.row.id }
          : { outcome: proposed.outcome, suggestionId: null }
      return out
    }),
)

/** The proposal chain, as the runner lists and resumes it. */
export const PROPOSE_SPACE_CHAIN: ChainDef<
  ProposeSpaceInput,
  ProposeSpaceOutput
> = {
  name: PROPOSE_SPACE_CHAIN_NAME,
  chain: chain(readStep, draftStep, proposeStep),
}
