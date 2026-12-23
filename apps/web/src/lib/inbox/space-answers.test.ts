import { randomUUID } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { eq, inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { entity, entitySpace, space, suggestion } from '@spaces/db/schema'
import { user } from '@spaces/db/schema/auth'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import type { SpaceTagPayload } from '@spaces/core/ai/space-tag'
import { HOLD_MS, createHeldDecisions } from '#/lib/held-decisions'
import {
  GROUP_CALL_MAX,
  groupCallSchema,
  heldView,
  readHeldBeacon,
  withoutHeld,
  writeHeldGroup,
} from './held'
import type { HeldDecision } from './held'
import { listInboxProgram } from './queue'
import type { InboxRow } from './queue'
import { reviewGroupsProgram } from './review-groups'

vi.mock('#/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}))

const { runHeldDecisionProgram } = await import('./held-commit')

/**
 * A re-check's answers in Review: they stand under the space they propose,
 * in `May now belong`, and the group's verbs decide every row of it. A
 * record's own `Suggest spaces` proposal carries no origin and stays on the
 * record's card.
 */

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

const propose = (entityId: string, payload: SpaceTagPayload) =>
  Effect.runPromise(
    proposeProgram({
      entityId,
      kind: 'space_tag',
      payload,
      rationale: 'Makes grid batteries.\nAsked again after the change.',
      refs: [],
      proposedBy: { type: 'system' },
    }),
  )

let actorId: string
let energy: string
let storage: string
let a: string
let b: string
let c: string
let ids: Array<string>
let own: string

beforeEach(async () => {
  const actor = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!actor) throw new Error('the test seed has no user')
  actorId = actor.id
  const tag = randomUUID().slice(0, 8)
  energy = await mkSpace('Energy', `en_${tag}`, null)
  storage = await mkSpace('Storage', `en_${tag}.storage`, energy)
  a = await mkEntity('company', `Voltstack ${tag}`)
  b = await mkEntity('company', `Gridwell ${tag}`)
  c = await mkEntity('company', `Ownpress ${tag}`)
  const origin = { kind: 'recheck', spaceId: storage, lineId: null } as const
  const label = 'Energy / Storage'
  ids = [
    (await propose(a, { spaceId: storage, label, confidence: 0.8, origin })).id,
    (await propose(b, { spaceId: storage, label, origin })).id,
  ]
  own = (await propose(c, { spaceId: storage, label })).id
})

const inbox = (spaceId: string | null = null) =>
  Effect.runPromise(listInboxProgram({ record: null, space: spaceId }))

/** The space answers heads for this test's space: earlier tests' stay open. */
const answersOf = (rows: ReadonlyArray<InboxRow>) =>
  rows.flatMap((r) =>
    r.kind === 'space_answers' && r.space.id === storage ? [r] : [],
  )

describe('a re-check’s answers in Review', () => {
  it('stand under one head for the space, in May now belong', async () => {
    const rows = await inbox()
    const heads = answersOf(rows)
    expect(heads).toHaveLength(1)
    const head = heads.at(0)
    expect(head?.space).toEqual({
      id: storage,
      name: 'Storage',
      path: 'Energy / Storage',
    })
    expect(head?.origin).toBe('Re-check')
    expect(head?.groups.map((g) => [g.key, g.label])).toEqual([
      ['may_now_belong', 'May now belong'],
    ])
    expect(
      head?.groups.at(0)?.entries.map((e) => [e.record.id, e.record.kind]),
    ).toEqual([
      [b, 'company'],
      [a, 'company'],
    ])
  })

  it('a record’s own Suggest spaces proposal stays on its card', async () => {
    const rows = await inbox()
    const card = rows.find((r) => r.kind === 'suggestion' && r.id === c)
    expect(
      card?.kind === 'suggestion' ? card.suggestions.map((s) => s.id) : [],
    ).toEqual([own])
    expect(
      answersOf(rows).flatMap((h) =>
        h.groups.flatMap((g) => g.entries.map((e) => e.item.id)),
      ),
    ).not.toContain(own)
  })

  it('Review’s space filter and Today’s Review row count them under the space', async () => {
    const filtered = await inbox(storage)
    expect(answersOf(filtered).at(0)?.groups.at(0)?.entries).toHaveLength(2)
    // The record's own proposal follows its record's filing: it has none.
    expect(filtered.some((r) => r.kind === 'suggestion')).toBe(false)

    const groups = await Effect.runPromise(reviewGroupsProgram())
    const here = groups.find((g) => g.spaceId === storage)
    expect(here).toMatchObject({ spaceLabel: 'Energy / Storage', total: 2 })
  })

  it('Accept all files every company in the group', async () => {
    const out = await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'accept-group', ids },
        { id: actorId, admin: false },
      ),
    )
    expect(out).toEqual({ ok: true, already: false })
    const filed = await db
      .select({ entityId: entitySpace.entityId })
      .from(entitySpace)
      .where(eq(entitySpace.spaceId, storage))
    expect(filed.map((f) => f.entityId).sort()).toEqual([a, b].sort())
    expect(answersOf(await inbox())).toEqual([])
  })

  it('Dismiss all rejects every row and files none', async () => {
    await Effect.runPromise(
      runHeldDecisionProgram(
        { verb: 'dismiss-group', ids },
        { id: actorId, admin: false },
      ),
    )
    const decided = await db
      .select({ id: suggestion.id, status: suggestion.status })
      .from(suggestion)
      .where(eq(suggestion.status, 'rejected'))
    expect(decided.map((d) => d.id)).toEqual(expect.arrayContaining(ids))
    expect(
      await db
        .select()
        .from(entitySpace)
        .where(eq(entitySpace.spaceId, storage)),
    ).toEqual([])
  })
})

describe('Accept all behind the hold', () => {
  it('hides every row of the group; Undo within five seconds writes none', async () => {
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
      const decision: HeldDecision = { verb: 'accept-group', ids }
      const commit = vi.fn(async () => undefined)
      store.hold('group', { decision, commit, label: '2 added to Storage' })

      // One toast for the group, and every row of it gone from the queue.
      expect(undos).toHaveLength(1)
      const view = heldView([decision])
      expect(answersOf(withoutHeld(await inbox(), view))).toEqual([])

      vi.advanceTimersByTime(HOLD_MS - 1)
      undos.at(0)?.()
      vi.advanceTimersByTime(HOLD_MS)
      expect(commit).not.toHaveBeenCalled()

      store.hold('group', { decision, commit, label: '2 added to Storage' })
      await vi.advanceTimersByTimeAsync(HOLD_MS)
      expect(commit).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a group past one call’s size', () => {
  it('holds as one decision, and its write decides every row a call at a time', async () => {
    const n = GROUP_CALL_MAX + 1
    const companies = (
      await db
        .insert(entity)
        .values(
          Array.from({ length: n }, (_, i) => ({
            kind: 'company' as const,
            canonicalName: `Bulk ${String(i)}`,
          })),
        )
        .returning({ id: entity.id })
    ).map((r) => r.id)
    const origin = { kind: 'import', batchId: randomUUID() } as const
    const many = (
      await db
        .insert(suggestion)
        .values(
          companies.map((entityId) => ({
            entityId,
            kind: 'space_tag' as const,
            payload: { spaceId: storage, label: 'Energy / Storage', origin },
            rationale: 'Bulk.',
            proposedByType: 'system' as const,
          })),
        )
        .returning({ id: suggestion.id })
    ).map((r) => r.id)

    // The beacon still carries the whole group as one decision.
    const decision = { verb: 'dismiss-group', ids: many } as const
    expect(readHeldBeacon({ decisions: [decision] })).toEqual([decision])

    const decode = Schema.decodeUnknownSync(groupCallSchema)
    expect(() => decode(decision)).toThrow()
    const sizes: Array<number> = []
    await writeHeldGroup(decision, async (body) => {
      // Each call is one the server fn accepts.
      const call = decode(body)
      sizes.push(call.ids.length)
      const out = await Effect.runPromise(
        runHeldDecisionProgram(
          { verb: call.verb, ids: [...call.ids] },
          { id: actorId, admin: false },
        ),
      )
      expect(out.ok).toBe(true)
    })
    expect(sizes).toEqual([GROUP_CALL_MAX, 1])
    const decided = await db
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(inArray(suggestion.id, many))
    expect(decided.every((d) => d.status === 'rejected')).toBe(true)
    expect(decided).toHaveLength(n)
  })
})
