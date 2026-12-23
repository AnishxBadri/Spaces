import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, entitySpace, space, suggestion } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import type { SpaceUntagPayload } from '@spaces/core/ai/space-untag'
import { HOLD_MS, createHeldDecisions } from '#/lib/held-decisions'
import { acceptProgram, rejectProgram } from '#/lib/ai/propose'
import { listSpacesProgram } from '#/lib/spaces/read'
import { flattenInbox } from '#/lib/today/proposals'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { decisionWords } from './decision-words'
import { heldView, withoutHeld } from './held'
import type { HeldDecision } from './held'
import { listInboxProgram, listOpenSuggestionTitlesProgram } from './queue'
import type { InboxRow } from './queue'
import { reviewGroupsProgram } from './review-groups'
import { waitingTitle } from './waiting-title'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))
vi.mock('#/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}))

const { runHeldDecisionProgram } = await import('./held-commit')

/**
 * A re-check's removals: a `space_untag` stands under its space in Review,
 * in `May no longer belong` after `May now belong`; accepting is the only
 * thing that removes the filing, by the accepter, and a `Keep` closes it
 * having written nothing.
 */

const ME = FIXTURE_ACTOR.id
const DECIDER = { type: 'user', id: ME } as const
const LABEL = 'Energy / Storage'

async function mkEntity(kind: 'space' | 'company', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('insert returned nothing')
  return row.id
}

async function mkSpace(name: string, path: string, parentId: string | null) {
  const id = await mkEntity('space', name)
  await db.insert(space).values({
    entityId: id,
    parentId,
    slug: path.split('.').at(-1) ?? path,
    path,
  })
  return id
}

const removal = (spaceId: string): SpaceUntagPayload => ({
  spaceId,
  label: LABEL,
  confidence: 0.7,
  origin: { kind: 'recheck', spaceId, lineId: null },
})

const proposeRemoval = (entityId: string, spaceId: string) =>
  Effect.runPromise(
    proposeProgram({
      entityId,
      kind: 'space_untag',
      payload: removal(spaceId),
      rationale: 'Software only, no hardware.\nAsked again after the change.',
      refs: [],
      proposedBy: { type: 'user', id: ME },
    }),
  )

const filingsOf = (spaceId: string) =>
  db
    .select({ entityId: entitySpace.entityId })
    .from(entitySpace)
    .where(eq(entitySpace.spaceId, spaceId))

const inbox = (spaceId: string | null = null) =>
  Effect.runPromise(listInboxProgram({ record: null, space: spaceId }))

let storage: string
let byHand: string
let byAi: string
let maybe: string
let removals: Array<string>

const answersOf = (rows: ReadonlyArray<InboxRow>) =>
  rows.flatMap((r) =>
    r.kind === 'space_answers' && r.space.id === storage ? [r] : [],
  )

beforeEach(async () => {
  const tag = randomUUID().slice(0, 8)
  const energy = await mkSpace('Energy', `en_${tag}`, null)
  storage = await mkSpace('Storage', `en_${tag}.storage`, energy)
  byHand = await mkEntity('company', `Ledgerly ${tag}`)
  byAi = await mkEntity('company', `Paperwork ${tag}`)
  maybe = await mkEntity('company', `Voltstack ${tag}`)
  await db.insert(entitySpace).values([
    { entityId: byHand, spaceId: storage, source: 'manual', createdBy: ME },
    { entityId: byAi, spaceId: storage, source: 'ai', confidence: 0.6 },
  ])
  removals = [
    (await proposeRemoval(byHand, storage)).id,
    (await proposeRemoval(byAi, storage)).id,
  ]
  await Effect.runPromise(
    proposeProgram({
      entityId: maybe,
      kind: 'space_tag',
      payload: {
        spaceId: storage,
        label: LABEL,
        origin: { kind: 'recheck', spaceId: storage, lineId: null },
      },
      rationale: 'Builds grid batteries.',
      refs: [],
      proposedBy: { type: 'user', id: ME },
    }),
  )
})

describe('a removal in Review', () => {
  it('stands under the space in May no longer belong, after May now belong', async () => {
    const head = answersOf(await inbox()).at(0)
    expect(head?.groups.map((g) => [g.key, g.label])).toEqual([
      ['may_now_belong', 'May now belong'],
      ['may_no_longer_belong', 'May no longer belong'],
    ])
    const gone = head?.groups.at(1)
    expect(gone?.entries.map((e) => e.record.id).sort()).toEqual(
      [byHand, byAi].sort(),
    )
    expect(gone?.entries.at(0)?.item.rationale).toContain('Software only')
    // A filtered Review and Today's row count it under the space too.
    expect(answersOf(await inbox(storage)).at(0)?.groups).toHaveLength(2)
    const groups = await Effect.runPromise(reviewGroupsProgram())
    expect(groups.find((g) => g.spaceId === storage)?.total).toBe(3)
  })

  it('reads in its own words in Review, Today and the record rail', async () => {
    const item = { kind: 'space_untag' as const, payload: removal(storage) }
    expect(decisionWords(item)).toMatchObject({
      accept: 'Remove from space',
      reject: 'Keep',
    })
    expect(waitingTitle({ ...item, source: null }, (s) => s)).toBe(
      `Remove from ${LABEL}`,
    )
    const rows = flattenInbox(answersOf(await inbox()), {
      today: '2026-12-23',
      filedIn: {},
    })
    const leaves = rows.flatMap((r) => (r.kind === 'group' ? r.children : []))
    const leaf = leaves.find(
      (l) => l.target.kind === 'suggestion' && l.target.item.id === removals[0],
    )
    expect(leaf).toMatchObject({
      line: `May no longer belong in ${LABEL}`,
      primary: 'Remove from space',
      dismiss: 'Keep',
    })
    // A record's Waiting count includes it.
    const waiting = await Effect.runPromise(
      listOpenSuggestionTitlesProgram(byHand, ME),
    )
    expect(waiting.count).toBe(1)
    expect(waiting.items.at(0)?.title).toBe(`Remove from ${LABEL}`)
  })

  it('is one open proposal per company and space', async () => {
    const again = await proposeRemoval(byHand, storage)
    expect(again.id).toBe(removals[0])
    const open = await db
      .select({ id: suggestion.id })
      .from(suggestion)
      .where(
        and(
          eq(suggestion.kind, 'space_untag'),
          eq(suggestion.entityId, byHand),
          eq(suggestion.status, 'open'),
        ),
      )
    expect(open).toHaveLength(1)
  })
})

describe('deciding a removal', () => {
  it('Remove from space takes a hand filing out, by the accepter, and the counts follow', async () => {
    const before = (await Effect.runPromise(listSpacesProgram(ME))).find(
      (s) => s.id === storage,
    )
    expect(before?.companies).toBe(2)
    const id = removals.at(0) ?? ''
    const accepted = await Effect.runPromise(acceptProgram(id, DECIDER))
    expect(accepted).toMatchObject({
      kind: 'space_untag',
      spaceId: storage,
      removed: true,
    })
    expect((await filingsOf(storage)).map((f) => f.entityId)).toEqual([byAi])
    const line = (
      await db
        .select()
        .from(activity)
        .where(
          and(
            eq(activity.verb, 'space.untagged'),
            eq(activity.subjectEntityId, byHand),
          ),
        )
    ).at(0)
    expect(line).toMatchObject({
      actorId: ME,
      objectEntityId: storage,
      meta: { suggestionId: id },
    })
    const after = (await Effect.runPromise(listSpacesProgram(ME))).find(
      (s) => s.id === storage,
    )
    expect(after?.companies).toBe(1)
  })

  it('a filing already gone makes the accept a no-op that closes the card', async () => {
    await db
      .delete(entitySpace)
      .where(
        and(eq(entitySpace.entityId, byAi), eq(entitySpace.spaceId, storage)),
      )
    const accepted = await Effect.runPromise(
      acceptProgram(removals.at(1) ?? '', DECIDER),
    )
    expect(accepted).toMatchObject({ kind: 'space_untag', removed: false })
    expect(accepted.suggestion.status).toBe('accepted')
  })

  it('Keep closes the card and leaves the filing', async () => {
    await Effect.runPromise(rejectProgram(removals.at(0) ?? '', DECIDER))
    expect((await filingsOf(storage)).map((f) => f.entityId).sort()).toEqual(
      [byHand, byAi].sort(),
    )
  })

  it('Remove all removes every filing in the group', async () => {
    const out = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'accept-group', ids: removals },
        { id: ME, admin: false },
      ),
    )
    expect(out).toEqual({ ok: true, already: false })
    expect(await filingsOf(storage)).toEqual([])
  })

  it('Remove all then Undo removes nothing', async () => {
    vi.useFakeTimers()
    try {
      const undos: Array<() => void> = []
      const store = createHeldDecisions({
        now: () => 0,
        show: (_key, _label, undo) => void undos.push(undo),
        dismiss: () => {},
        error: () => {},
        beacon: () => true,
      })
      const decision: HeldDecision = { verb: 'accept-group', ids: removals }
      const commit = vi.fn(() =>
        Effect.runPromise(
          runHeldDecisionProgram(decision, { id: ME, admin: false }),
        ),
      )
      store.hold('group', { decision, commit, label: '2 removed from Storage' })
      const view = heldView([decision])
      const held = answersOf(withoutHeld(await inbox(), view)).at(0)
      expect(held?.groups.map((g) => g.key)).toEqual(['may_now_belong'])

      vi.advanceTimersByTime(HOLD_MS - 1)
      undos.at(0)?.()
      await vi.advanceTimersByTimeAsync(HOLD_MS)
      expect(commit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
    expect(await filingsOf(storage)).toHaveLength(2)
    expect(answersOf(await inbox()).at(0)?.groups).toHaveLength(2)
  })
})
