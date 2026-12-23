import { Cause, Effect, Exit, Option } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import {
  attributeEvent,
  company,
  entity,
  entitySpace,
  note,
  space,
} from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { user } from '@spaces/db/schema/auth'
import { proposeProgram } from '@spaces/core/writes/suggestions/propose'
import { acceptProgram } from '#/lib/ai/propose'
import { listInboxProgram } from '#/lib/inbox/queue'
import { createApiTokenProgram } from '#/lib/tokens/store'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { toolRegistry } from './registry'
import type { ToolCaller } from './registry'
import { listChangesProgram } from './tools-changes'
import { listProposalsProgram, listReviewProgram } from './tools-review'

/**
 * `list_changes`, `list_review` and `list_proposals`: what happened since a
 * day, worded as one sentence per change with its actor; what waits in the
 * owner's Review, card for card the page's; and what one token proposed and
 * what became of it, never another token's.
 */

const me = { id: FIXTURE_ACTOR.id }
const tag = crypto.randomUUID().slice(0, 8)

const dayAfter = (n: number) => {
  const at = new Date()
  at.setUTCDate(at.getUTCDate() + n)
  return at.toISOString().slice(0, 10)
}
const yesterday = dayAfter(-1)

/** The sentence a refused call answers with. */
const refusal = async (exit: Promise<Exit.Exit<unknown, Error>>) => {
  const done = await exit
  if (Exit.isSuccess(done)) throw new Error('expected a refusal')
  const failure = Cause.findErrorOption(done.cause)
  return Option.isSome(failure) ? failure.value.message : null
}

async function anEntity(
  kind: 'company' | 'deal',
  name: string,
  sensitive = false,
): Promise<string> {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: `${name} ${tag}`, sensitive })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('entity not written')
  if (kind === 'company') await db.insert(company).values({ entityId: row.id })
  return row.id
}

async function aSpace(name: string): Promise<{ id: string; path: string }> {
  const row = (
    await db
      .insert(entity)
      .values({ kind: 'space', canonicalName: `${name} ${tag}` })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('space not written')
  const slug = `lc${tag.replace(/-/g, '')}${name.toLowerCase()}`
  await db
    .insert(space)
    .values({ entityId: row.id, parentId: null, slug, path: slug })
  return { id: row.id, path: slug }
}

async function aMember(name: string): Promise<string> {
  const row = (
    await db
      .insert(user)
      .values({
        id: crypto.randomUUID(),
        name,
        email: `${crypto.randomUUID()}@fund.example`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: user.id })
  ).at(0)
  if (!row) throw new Error('member not written')
  return row.id
}

const tokenCaller = async (name: string): Promise<ToolCaller> => {
  const token = await Effect.runPromise(
    createApiTokenProgram({ userId: FIXTURE_ACTOR.id, name }),
  )
  return {
    userId: FIXTURE_ACTOR.id,
    proposer: { kind: 'token', tokenId: token.id },
  }
}

let ownerName: string

beforeAll(async () => {
  const row = (
    await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, FIXTURE_ACTOR.id))
  ).at(0)
  if (!row) throw new Error('no fixture actor')
  ownerName = row.name
})

describe('list_changes', () => {
  it('tells a stage move made today, since yesterday, as one sentence with its actor', async () => {
    const deal = await anEntity('deal', 'Halo seed')
    await db.insert(attributeEvent).values({
      entityId: deal,
      attrSlug: 'stage',
      from: 'meeting',
      to: 'diligence',
      actorType: 'user',
      actorId: FIXTURE_ACTOR.id,
    })
    const answer = await Effect.runPromise(
      listChangesProgram(me, { since: yesterday, record: deal }),
    )
    expect(answer.total).toBe(1)
    expect(answer.cut).toBe(false)
    expect(answer.changes).toEqual([
      {
        at: expect.any(String),
        who: ownerName,
        what: `${ownerName} moved Halo seed ${tag} from Meeting to Diligence.`,
        record: {
          id: deal,
          name: `Halo seed ${tag}`,
          url: expect.stringContaining(deal),
          sensitive: false,
        },
        others: [],
      },
    ])

    // Through the table: every record it names is touched.
    const viaTable = await Effect.runPromise(
      toolRegistry.call('list_changes', await tokenCaller('changes'), {
        since: yesterday,
        record: `Halo seed ${tag}`,
      }),
    )
    expect(viaTable.touches).toEqual([deal])
    expect(viaTable.found).toBe(1)
    expect(viaTable.wrote).toBeNull()
  })

  it('folds eight value changes in one save into one change naming the fields', async () => {
    const acme = await anEntity('company', 'Acme Eight')
    const at = new Date()
    const slugs = [
      'description',
      'location',
      'founded_year',
      'employees',
      'twitter',
      'linkedin',
      'crunchbase',
      'website',
    ]
    await db.insert(attributeEvent).values(
      slugs.map((slug, i) => ({
        entityId: acme,
        attrSlug: slug,
        to: `v${String(i)}`,
        actorType: 'user' as const,
        actorId: FIXTURE_ACTOR.id,
        at,
      })),
    )
    const answer = await Effect.runPromise(
      listChangesProgram(me, { since: yesterday, record: acme }),
    )
    expect(answer.total).toBe(1)
    const only = answer.changes.at(0)
    expect(only?.who).toBe(ownerName)
    // Each field once, by its registry name where the object has one.
    const fields = /changed (.+) on Acme Eight/.exec(only?.what ?? '')?.at(1)
    expect(fields?.split(/, | and /)).toHaveLength(slugs.length)
    expect(fields).toContain('Location')
    expect(fields).toContain('Description')
  })

  it('leaves out a change on a record outside the space asked about', async () => {
    const storage = await aSpace('Storage')
    const inside = await anEntity('company', 'Inside Co')
    const outside = await anEntity('company', 'Outside Co')
    await db
      .insert(entitySpace)
      .values({ entityId: inside, spaceId: storage.id })
    await db.insert(activity).values([
      {
        actorId: FIXTURE_ACTOR.id,
        verb: 'company.created',
        subjectEntityId: inside,
      },
      {
        actorId: FIXTURE_ACTOR.id,
        verb: 'company.created',
        subjectEntityId: outside,
      },
    ])
    const answer = await Effect.runPromise(
      listChangesProgram(me, {
        since: yesterday,
        space: { id: `Storage ${tag}` },
      }),
    )
    const ids = answer.changes.map((c) => c.record.id)
    expect(ids).toContain(inside)
    expect(ids).not.toContain(outside)
    expect(answer.changes.find((c) => c.record.id === inside)?.what).toBe(
      `${ownerName} created Inside Co ${tag}.`,
    )
  })

  it('names a note only when the owner may read it', async () => {
    const teammate = await aMember('Priya')
    const target = await anEntity('company', 'Noted Co')
    const notes = await Promise.all(
      [
        { title: 'Shared memo', visibility: 'shared' as const },
        { title: 'Priya private', visibility: 'private' as const },
      ].map(async (n) => {
        const row = (
          await db
            .insert(entity)
            .values({ kind: 'note', canonicalName: n.title })
            .returning({ id: entity.id })
        ).at(0)
        if (!row) throw new Error('note not written')
        await db.insert(note).values({
          entityId: row.id,
          authorId: teammate,
          title: n.title,
          visibility: n.visibility,
        })
        await db.insert(activity).values({
          actorId: teammate,
          verb: 'note.created',
          subjectEntityId: target,
          objectEntityId: row.id,
        })
        return row.id
      }),
    )
    const answer = await Effect.runPromise(
      listChangesProgram(me, { since: yesterday, record: target }),
    )
    const said = answer.changes.map((c) => c.what).sort()
    expect(said).toEqual([
      `Priya added a note to Noted Co ${tag}.`,
      `Priya added the note “Shared memo” to Noted Co ${tag}.`,
    ])
    expect(answer.changes.flatMap((c) => c.others.map((o) => o.id))).toEqual([
      notes[0],
    ])
  })

  it('names a sensitive record and withholds what changed on it', async () => {
    const secret = await anEntity('company', 'Quiet Co', true)
    await db.insert(attributeEvent).values({
      entityId: secret,
      attrSlug: 'location',
      to: 'Oslo',
      actorType: 'user',
      actorId: FIXTURE_ACTOR.id,
    })
    const answer = await Effect.runPromise(
      listChangesProgram(me, { since: yesterday, record: secret }),
    )
    expect(answer.changes.at(0)?.record).toMatchObject({
      id: secret,
      sensitive: true,
    })
    expect(answer.changes.at(0)?.what).not.toContain('location')
    expect(answer.changes.at(0)?.what).toContain('withheld')
  })

  it('refuses since 91 days back in a plain sentence', async () => {
    const message = await refusal(
      Effect.runPromiseExit(
        toolRegistry.call('list_changes', await tokenCaller('far'), {
          since: dayAfter(-91),
        }),
      ),
    )
    expect(message).toBe(
      `since reaches back at most 90 days, to ${dayAfter(-90)}; ${dayAfter(-91)} is further back than that`,
    )
  })
})

describe('list_review', () => {
  it('lists the same cards the owner’s Review page does, by count, and withholds a sensitive proposal', async () => {
    const open = await anEntity('company', 'Waiting Co')
    const secret = await anEntity('company', 'Hushed Co', true)
    for (const entityId of [open, secret])
      await Effect.runPromise(
        proposeProgram({
          entityId,
          kind: 'attribute_patch',
          payload: { location: { value: 'Oslo', refs: [], confidence: 1 } },
          proposedBy: { type: 'user', id: FIXTURE_ACTOR.id },
        }),
      )
    // The page's own read, with the page's own scope.
    const page = await Effect.runPromise(
      listInboxProgram({ record: null, viewer: me.id, actionItems: false }),
    )
    const answer = await Effect.runPromise(listReviewProgram(me, {}))
    expect(answer.total).toBe(page.length)
    expect(Object.values(answer.byKind).reduce((a, n) => a + n, 0)).toBe(
      page.length,
    )
    const waiting = answer.cards.find((c) => c.record?.id === open)
    expect(waiting).toMatchObject({
      kind: 'suggestion',
      proposed: 'Location',
      by: 'Spaces',
    })
    const hushed = answer.cards.find((c) => c.record?.id === secret)
    expect(hushed?.record?.sensitive).toBe(true)
    expect(hushed?.proposed).not.toContain('Location')

    // Narrowed to one record, as the page's `?record=` reads.
    const one = await Effect.runPromise(
      listReviewProgram(me, { record: `Waiting Co ${tag}` }),
    )
    expect(one.cards.map((c) => c.record?.id)).toEqual([open])
  })
})

describe('list_proposals', () => {
  it('returns what this token proposed and its status once a person accepts it, never another token’s', async () => {
    const target = await anEntity('company', 'Proposed Co')
    const mine = await tokenCaller('Claude Desktop')
    const theirs = await tokenCaller('Cursor')
    const propose = (caller: ToolCaller, location: string) =>
      Effect.runPromise(
        toolRegistry.call('propose_suggestion', caller, {
          entity: target,
          patch: { location: { value: location, refs: [], confidence: 0.8 } },
          rationale: 'Their site says so',
        }),
      )
    await propose(mine, 'Oslo')
    await propose(theirs, 'Bergen')

    const listed = async (caller: ToolCaller) =>
      Effect.runPromise(listProposalsProgram(me, caller.proposer, {}))
    const before = await listed(mine)
    expect(before.total).toBe(1)
    const proposal = before.proposals.at(0)
    expect(proposal).toMatchObject({
      kind: 'attribute_patch',
      proposed: 'Location',
      record: { id: target, name: `Proposed Co ${tag}` },
      status: 'open',
      decidedBy: null,
      decidedAt: null,
    })
    if (proposal === undefined) throw new Error('no proposal')

    await Effect.runPromise(
      acceptProgram(proposal.id, { type: 'user', id: FIXTURE_ACTOR.id }),
    )
    const after = await listed(mine)
    expect(after.proposals.at(0)).toMatchObject({
      id: proposal.id,
      status: 'accepted',
      decidedBy: ownerName,
      decidedAt: expect.any(String),
    })
    const accepted = await Effect.runPromise(
      listProposalsProgram(me, mine.proposer, { status: 'open' }),
    )
    expect(accepted.total).toBe(0)

    // The other token's proposal is its own, not this one's.
    const other = await listed(theirs)
    expect(other.proposals.map((p) => p.id)).not.toContain(proposal.id)
    expect(other.total).toBe(1)

    // Ask lists what the asker proposed in an Ask turn: none here.
    const ask = await Effect.runPromise(
      toolRegistry.call(
        'list_proposals',
        { userId: me.id, proposer: { kind: 'ask', runId: null } },
        {},
      ),
    )
    expect(ask.found).toBe(0)
  })
})
