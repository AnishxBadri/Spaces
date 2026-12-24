import { Effect } from 'effect'
import { db } from '@spaces/db'
import { ContextLeak } from '../../context/errors'
import type {
  ContextEntityNotFound,
  ContextQueryFailed,
} from '../../context/errors'
import { ref } from '../../context/ref'
import { lineOwners } from '../standing/read'
import { alongSpace, nearestFirst, query, standingRead } from './spaces'
import type { StandingSource, StandingTerm } from './spaces'

/**
 * What the AI reads at a space, for a person to read: the same
 * `standingRead` an assembly of that space stands on, every row whole and
 * none dropped for the budget. The viewer's own memory is read for the
 * viewer alone, and every term on the path that could enter is listed,
 * since there is no question to name one.
 */

/** Where a row comes from, `here` being the space the window is over. */
export type ReadsSource =
  | { kind: 'here' }
  | { kind: 'space'; spaceId: string; name: string }
  | { kind: 'me' }
  | { kind: 'fund' }
  | { kind: 'workspace' }

export type ReadsLine = { id: string; text: string; source: ReadsSource }

export type ReadsTerm = {
  id: string
  name: string
  definition: string
  source: ReadsSource
}

/** The four bands in reading order; the mandate is the fund's. */
export type SpaceReads = {
  mandate: { head: string; text: string } | null
  criteria: ReadonlyArray<ReadsLine>
  memory: ReadonlyArray<ReadsLine>
  terms: ReadonlyArray<ReadsTerm>
}

/**
 * The path's terms first, the nearest space's first and by name within
 * one, then the workspace-wide ones by name.
 */
const termsInOrder = (
  terms: ReadonlyArray<StandingTerm>,
  path: ReadonlyArray<{ id: string }>,
): Array<StandingTerm> => {
  const at = ({ source }: StandingTerm) =>
    source.kind === 'space'
      ? path.findIndex((s) => s.id === source.spaceId)
      : path.length
  return terms
    .map((t, i) => ({ t, i, at: at(t) }))
    .sort((a, b) => (a.at !== b.at ? a.at - b.at : a.i - b.i))
    .map((x) => x.t)
}

export const spaceReadsProgram = Effect.fn('spaceReadsProgram')(function* (
  spaceId: string,
  viewer: { id: string },
): Effect.fn.Return<
  SpaceReads,
  ContextQueryFailed | ContextEntityNotFound | ContextLeak
> {
  const along = yield* alongSpace(spaceId)
  const read = yield* standingRead(along, {
    readerId: viewer.id,
    audience: 'asker',
    terms: 'all',
  })
  // The same output check an assembly runs: a person's line shown to anyone
  // but that person means the fetch lost its filter.
  if (read.memory.length > 0)
    for (const l of yield* query(() =>
      lineOwners(
        db,
        read.memory.map((m) => m.id),
      ),
    ))
      if (l.userId !== null && l.userId !== viewer.id)
        return yield* new ContextLeak({
          ref: ref.line(l.id),
          message: 'Another person’s memory reached what the AI reads',
        })
  const sourceOf = (s: StandingSource): ReadsSource =>
    s.kind !== 'space'
      ? s
      : s.spaceId === spaceId
        ? { kind: 'here' }
        : { kind: 'space', spaceId: s.spaceId, name: s.name }
  const line = (l: (typeof read.criteria)[number]): ReadsLine => ({
    id: l.id,
    text: l.text,
    source: sourceOf(l.source),
  })
  return {
    mandate:
      read.mandate === null
        ? null
        : { head: read.mandate.head, text: read.mandate.text },
    criteria: read.criteria.map(line),
    memory: read.memory.map(line),
    terms: termsInOrder(read.terms, nearestFirst(along.chain, along.filed)).map(
      (t) => ({
        id: t.id,
        name: t.name,
        definition: t.definition,
        source: sourceOf(t.source),
      }),
    ),
  }
})
