import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

/**
 * The record page splits one timeline into two tabs, Interactions and
 * History, so neither tab's rows may push the other's out: History is cut at
 * its own 60, interactions only by their own queries (25 ahead, 50 past).
 * Dynamic imports: the harness points `DATABASE_URL` at this
 * worker's database before `@spaces/db` loads.
 */
const HISTORY_CAP = 60
const PAST_CAP = 50
const AHEAD_CAP = 25

/** Minutes after a fixed past instant, so every row is behind `now()`. */
const minute = (n: number) => new Date(Date.UTC(2025, 0, 1, 0, n))
/** Minutes after a fixed far-future instant, so every row is ahead. */
const ahead = (n: number) => new Date(Date.UTC(2099, 0, 1, 0, n))

const seed = async (history: number, interactions: number) => {
  const { db } = await import('@spaces/db')
  const { entity, interaction, interactionEntity } =
    await import('@spaces/db/schema')
  const { activity } = await import('@spaces/db/schema/activity')
  const row = (
    await db
      .insert(entity)
      .values({
        kind: 'company',
        canonicalName: `Tabs ${history}/${interactions}`,
      })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error('no entity')
  return {
    id: row.id,
    /** `count` activity macros, the first at `from`, a minute apart. */
    macros: async (count: number, from: number) => {
      if (count === 0) return
      await db.insert(activity).values(
        Array.from({ length: count }, (_, i) => ({
          actorId: FIXTURE_ACTOR.id,
          verb: 'company.created',
          subjectEntityId: row.id,
          at: minute(from + i),
        })),
      )
    },
    /** `count` emails on this record, the first at `from`, a minute apart. */
    emails: async (count: number, from: number, when = minute) => {
      if (count === 0) return []
      const ids = await db
        .insert(interaction)
        .values(
          Array.from({ length: count }, (_, i) => ({
            kind: 'email' as const,
            subject: `Email ${i}`,
            occurredAt: when(from + i),
          })),
        )
        .returning({ id: interaction.id })
      await db
        .insert(interactionEntity)
        .values(ids.map((r) => ({ interactionId: r.id, entityId: row.id })))
      return ids.map((r) => r.id)
    },
  }
}

const timeline = async (entityId: string) => {
  const { recordTimelineProgram } = await import('./record')
  return Effect.runPromise(
    recordTimelineProgram(entityId, { id: FIXTURE_ACTOR.id }),
  )
}

const split = (
  items: ReadonlyArray<{ type: string; id: string; at: string }>,
) => ({
  history: items.filter((i) => i.type !== 'interaction'),
  interactions: items.filter((i) => i.type === 'interaction'),
})

describe('the record timeline, cut per tab', () => {
  it('keeps the History row when newer and upcoming emails outnumber the cap', async () => {
    const r = await seed(1, 100)
    await r.macros(1, 0)
    await r.emails(70, 10)
    await r.emails(30, 0, ahead)

    const { history, interactions } = split(await timeline(r.id))
    expect(history).toHaveLength(1)
    expect(interactions).toHaveLength(
      Math.min(70, PAST_CAP) + Math.min(30, AHEAD_CAP),
    )
  })

  it('keeps the email when newer History rows outnumber the cap, and the 60 newest of those', async () => {
    const r = await seed(65, 1)
    await r.emails(1, 0)
    await r.macros(65, 10)

    const { history, interactions } = split(await timeline(r.id))
    expect(interactions).toHaveLength(1)
    expect(history).toHaveLength(HISTORY_CAP)
    // The five oldest macros (minutes 10–14) are the ones cut.
    expect(
      history
        .map((h) => h.at)
        .sort()
        .at(0),
    ).toBe(minute(15).toISOString())
  })

  it('returns min(count, cap) of each tab, newest first, no id twice', async () => {
    for (const historyCount of [0, 1, 59, 60, 61, 70])
      for (const interactionCount of [0, 1, 40]) {
        const r = await seed(historyCount, interactionCount)
        // The two tabs' rows share their minutes.
        await r.macros(historyCount, 0)
        await r.emails(interactionCount, 0)

        const items = await timeline(r.id)
        const { history, interactions } = split(items)
        const at = `${historyCount}×${interactionCount}`
        expect(history.length, at).toBe(Math.min(historyCount, HISTORY_CAP))
        expect(interactions.length, at).toBe(
          Math.min(interactionCount, PAST_CAP),
        )
        expect(new Set(items.map((i) => i.id)).size, at).toBe(items.length)
        for (let i = 1; i < items.length; i++)
          expect(items[i - 1].at >= items[i].at, at).toBe(true)
      }
  })

  it('orders rows sharing one instant by id, the same on every load', async () => {
    const r = await seed(4, 4)
    // Every row at one instant.
    const { db } = await import('@spaces/db')
    const { activity } = await import('@spaces/db/schema/activity')
    const { interaction } = await import('@spaces/db/schema')
    const { eq, inArray } = await import('drizzle-orm')
    await r.macros(4, 0)
    const emails = await r.emails(4, 0)
    await db
      .update(activity)
      .set({ at: minute(0) })
      .where(eq(activity.subjectEntityId, r.id))
    await db
      .update(interaction)
      .set({ occurredAt: minute(0) })
      .where(inArray(interaction.id, emails))

    const first = (await timeline(r.id)).map((i) => i.id)
    const second = (await timeline(r.id)).map((i) => i.id)
    expect(first).toHaveLength(8)
    expect(second).toEqual(first)
    expect(first).toEqual([...first].sort())
  })
})
