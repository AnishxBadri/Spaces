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
import { PROPOSED_CRITERIA_MAX } from '@spaces/core/ai/space-propose'
import { proposeSplitWith } from '@spaces/core/writes/suggestions/split'
import { readCompanyMaterialProgram } from './place-chain'
import { readDraft } from './propose-space-chain'

/**
 * The split chain: a group of a crowded space's companies that stands
 * apart from the rest, and the child space it has earned, drafted as one
 * `space_split` card.
 * - `read` (fetch): each company's own material, as the chain's member
 *   reads it, a sensitive passage never, cut to its share.
 * - `draft` (create): one call on the writing lane drafts the child's name
 *   and criteria line (280 characters at most), with the parent's path and
 *   criteria beside the companies. An answer in no shape to read fails the
 *   run: no card is made.
 * - `propose` (act): the card, through the one split proposer, which names
 *   only the companies still filed directly in the parent, in the order
 *   handed in, and holds it back behind an open split of the parent or a
 *   dismissed one of the same group.
 * The group is not the model's: the caller hands it in.
 */

export const SPLIT_SPACE_CHAIN_NAME = 'Propose a split'

/** Each company's share of what the draft reads. */
export const SPLIT_CHARS_PER_COMPANY = 1_500

const Company = Schema.Struct({ id: Schema.String, name: Schema.String })

export const SplitSpaceInput = Schema.Struct({
  parent: Schema.Struct({
    spaceId: Schema.String,
    /** The parent's path, as names. */
    label: Schema.String,
    criteria: Schema.NullOr(Schema.String),
  }),
  /** The group, most central first: the order examples are marked in. */
  companies: Schema.Array(Company),
})
export type SplitSpaceInput = typeof SplitSpaceInput.Type

const Passage = Schema.Struct({ ref: Schema.String, text: Schema.String })

const Read = Schema.Struct({
  ...SplitSpaceInput.fields,
  material: Schema.Array(
    Schema.Struct({ id: Schema.String, passages: Schema.Array(Passage) }),
  ),
})
type Read = typeof Read.Type

const Drafted = Schema.Struct({
  ...SplitSpaceInput.fields,
  name: Schema.String,
  criteria: Schema.String,
})
type Drafted = typeof Drafted.Type

export const SplitSpaceOutput = Schema.Struct({
  outcome: Schema.Literals(['proposed', 'held', 'gone']),
  suggestionId: Schema.NullOr(Schema.String),
})
export type SplitSpaceOutput = typeof SplitSpaceOutput.Type

const readStep = step.fetch(
  'read',
  { input: SplitSpaceInput, output: Read },
  (input) =>
    Effect.gen(function* () {
      const material: Array<Read['material'][number]> = []
      for (const c of input.companies) {
        const read = yield* readCompanyMaterialProgram(
          // The writing lane is asked on its normal route: a sensitive
          // passage never goes, wherever that route runs.
          { companyId: c.id, excludeSensitive: true },
          SPLIT_CHARS_PER_COMPANY,
        )
        material.push({ id: c.id, passages: read.material })
      }
      const out: Read = { ...input, material }
      return out
    }),
)

const DRAFT_INSTRUCTIONS = [
  'The fund files every company it tracks in a tree of spaces: markets, sectors or themes. The companies below are filed in one space and form a group that stands apart from the rest of it. Draft the one new space beneath it that they share.',
  `Answer with JSON only: {"name": "...", "criteria": "..."}. The name is a short market name, a few words. The criteria say in one or two plain sentences what belongs in the new space and not in the rest of its parent, ${String(PROPOSED_CRITERIA_MAX)} characters at most, so that a later reader can tell whether another company belongs. Use only what the companies' material says.`,
].join('\n')

/** The question: the parent and its criteria, then each company and its material. */
function draftSubject(r: Read): string {
  const lines = [
    `The new space would sit under: ${r.parent.label}`,
    ...(r.parent.criteria === null
      ? []
      : [`That space's criteria: ${truncate(r.parent.criteria.trim(), 600)}`]),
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
      parent: r.parent,
      companies: r.companies,
      ...draft,
    }
    return out
  }),
)

const proposeStep = step.act(
  'propose',
  { input: Drafted, output: SplitSpaceOutput },
  (d) =>
    Effect.gen(function* () {
      const { actor } = yield* Writer
      const proposed = yield* Effect.tryPromise({
        try: () =>
          proposeSplitWith(db, {
            payload: {
              name: d.name,
              criteria: d.criteria,
              parent: { spaceId: d.parent.spaceId, label: d.parent.label },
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
      const out: SplitSpaceOutput =
        proposed.outcome === 'proposed'
          ? { outcome: 'proposed', suggestionId: proposed.row.id }
          : { outcome: proposed.outcome, suggestionId: null }
      return out
    }),
)

/** The split chain, as the runner lists and resumes it. */
export const SPLIT_SPACE_CHAIN: ChainDef<SplitSpaceInput, SplitSpaceOutput> = {
  name: SPLIT_SPACE_CHAIN_NAME,
  chain: chain(readStep, draftStep, proposeStep),
}
