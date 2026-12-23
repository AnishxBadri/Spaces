import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Effect as Program } from 'effect'
import { memoryOfferLines } from './memory-offer'

/**
 * An offered memory in the queue: drawn as `Remember for …`, and a personal
 * one counted and listed for its person alone — in Review, Today's rows, a
 * record's Waiting, Review's groups and the Usage tallies.
 */

const SPACE = '0b6ad7a2-6a3e-4c4f-9a43-5d1f1d8b6c11'
const LINE = '7f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b'

describe('an offered memory’s words', () => {
  it.each([
    [
      { text: 'We never lead a round.', for: { kind: 'fund' } },
      ['Remember for the fund: "We never lead a round."'],
    ],
    [
      {
        text: 'Utility-scale only.',
        for: { kind: 'space', spaceId: SPACE, label: 'Energy › Storage' },
      },
      ['Remember for Energy › Storage: "Utility-scale only."'],
    ],
    [
      {
        text: 'We never lead a round.',
        for: { kind: 'person', userId: 'u1' },
        replaces: { lineId: LINE, text: 'We lead only at seed.' },
      },
      [
        'Remember for you: "We never lead a round."',
        'Replaces "We lead only at seed."',
      ],
    ],
  ])('%j', (payload, lines) => {
    expect(memoryOfferLines(payload)).toEqual(lines)
  })

  it('reads nothing off a payload that is not one', () => {
    expect(memoryOfferLines({ text: 'x' })).toBeNull()
  })
})

async function setup() {
  const { Effect } = await import('effect')
  const { db } = await import('@spaces/db')
  const { aiRun } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { resolveEntity } = await import('@spaces/core/writes/entities/resolve')
  const { proposeMemoryProgram, proposeProgram } =
    await import('@spaces/core/writes/suggestions/propose')
  const queue = await import('./queue')
  const { reviewGroupsProgram } = await import('./review-groups')
  const { flattenInbox } = await import('#/lib/today/proposals')
  const { usageViewProgram } = await import('#/lib/ai/usage')
  const tag = randomUUID().slice(0, 8)
  const aUser = async (name: string, role = 'member') => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `queue-${name.toLowerCase()}-${tag}`,
          name,
          email: `queue-${name.toLowerCase()}-${tag}@example.test`,
          role,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const run = <TValue, TError>(program: Program.Effect<TValue, TError>) =>
    Effect.runPromise(program)
  const aRun = async () => {
    const r = (
      await db
        .insert(aiRun)
        .values({
          task: `Ask ${tag}`,
          startedByType: 'system',
          status: 'done',
          finishedAt: new Date(),
        })
        .returning({ id: aiRun.id })
    ).at(0)
    if (!r) throw new Error('no run')
    return r.id
  }
  /** Every open suggestion id the viewer's Review lists. */
  const reviewIds = async (viewer: string) =>
    (await run(queue.listInboxProgram({ record: null, viewer }))).flatMap(
      (row) =>
        row.kind === 'suggestion' ? row.suggestions.map((s) => s.id) : [],
    )
  const todayKeys = async (viewer: string) =>
    flattenInbox(await run(queue.listInboxProgram({ record: null, viewer })), {
      today: '2026-12-23',
      filedIn: {},
    }).map((p) => p.key)
  return {
    tag,
    aUser,
    aRun,
    run,
    reviewIds,
    todayKeys,
    resolveEntity,
    proposeMemoryProgram,
    proposeProgram,
    queue,
    reviewGroupsProgram,
    usageViewProgram,
  }
}

describe('a personal offer is seen by one person', () => {
  it('is in its person’s Review and Today, and in nobody else’s, an admin’s included', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const root = await f.aUser('Root', 'admin')
    const mine = await f.run(
      f.proposeMemoryProgram({
        text: 'Answer me in bullet points.',
        for: { kind: 'person', userId: ana },
        proposedBy: { type: 'system' },
      }),
    )
    const fund = await f.run(
      f.proposeMemoryProgram({
        text: `We never lead a round ${f.tag}.`,
        for: { kind: 'fund' },
        proposedBy: { type: 'system' },
      }),
    )

    expect(await f.reviewIds(ana)).toEqual(
      expect.arrayContaining([mine.id, fund.id]),
    )
    for (const other of [bo, root]) {
      const ids = await f.reviewIds(other)
      expect(ids).toContain(fund.id)
      expect(ids).not.toContain(mine.id)
    }
    expect(await f.todayKeys(ana)).toContain(`suggestion:${mine.id}`)
    expect(await f.todayKeys(bo)).not.toContain(`suggestion:${mine.id}`)
    expect(await f.todayKeys(bo)).toContain(`suggestion:${fund.id}`)

    // The fund's and a person's offers sit on one `Memory` card.
    const rows = await f.run(
      f.queue.listInboxProgram({ record: null, viewer: ana }),
    )
    const card = rows.find(
      (r) => r.kind === 'suggestion' && r.record.kind === 'memory',
    )
    expect(card?.kind === 'suggestion' ? card.record.name : null).toBe('Memory')
  })

  it('is in no one else’s Waiting count, Review groups or Usage tally', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const company = await f.resolveEntity({
      kind: 'company',
      name: `Offered ${f.tag}`,
      source: { class: 'manual' },
    })
    const runId = await f.aRun()
    // A personal offer an assistant left on a record it was asked about.
    await f.run(
      f.proposeProgram({
        entityId: company.entityId,
        kind: 'guidance_line',
        payload: {
          text: 'Call me first.',
          for: { kind: 'person', userId: ana },
        },
        runId,
        proposedBy: { type: 'system' },
      }),
    )

    const waiting = async (viewer: string) =>
      (
        await f.run(
          f.queue.listOpenSuggestionTitlesProgram(company.entityId, viewer),
        )
      ).count
    expect(await waiting(ana)).toBe(1)
    expect(await waiting(bo)).toBe(0)

    const total = async (viewer: string) =>
      (await f.run(f.reviewGroupsProgram(viewer))).reduce(
        (n, g) => n + g.total,
        0,
      )
    expect(await total(ana)).toBe((await total(bo)) + 1)

    const tally = async (viewer: string) => {
      const view = await f.run(f.usageViewProgram(viewer))
      return {
        waiting: view.today.waiting,
        open: view.runs.find((r) => r.id === runId)?.suggestions.open,
      }
    }
    expect(await tally(ana)).toEqual({ waiting: 1, open: 1 })
    expect(await tally(bo)).toEqual({ waiting: 0, open: 0 })
  })
})
