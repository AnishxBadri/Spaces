import { Effect } from 'effect'
import { and, asc, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { standingLine } from '@spaces/db/schema'
import { activity } from '@spaces/db/schema/activity'
import { setSpaceCriteriaProgram } from '@spaces/core/writes/entities/space'
import { spaceSource } from '@spaces/core/writes/ai/chunk-sources'
import { createSpaceRow } from '#/lib/server/shared'
import { getSpaceProgram } from './read'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

/**
 * A space's criteria: a dated line superseded on change and ended on a
 * clear, one activity line per save that changes it, and blank stays blank —
 * never a placeholder stored.
 */

const me = FIXTURE_ACTOR.id

const set = (id: string, criteria: string) =>
  Effect.runPromise(setSpaceCriteriaProgram(me, { id, criteria }))

const lines = (id: string) =>
  db
    .select({ meta: activity.meta })
    .from(activity)
    .where(
      and(
        eq(activity.subjectEntityId, id),
        eq(activity.verb, 'space.criteria_changed'),
      ),
    )

/** Every criteria line of the space, oldest first. */
const history = (id: string) =>
  db
    .select({
      id: standingLine.id,
      text: standingLine.text,
      createdBy: standingLine.createdBy,
      supersedesId: standingLine.supersedesId,
      endedAt: standingLine.endedAt,
      endedBy: standingLine.endedBy,
    })
    .from(standingLine)
    .where(and(eq(standingLine.spaceId, id), eq(standingLine.kind, 'criteria')))
    .orderBy(asc(standingLine.createdAt))

const stored = async (id: string) =>
  (await Effect.runPromise(getSpaceProgram(id, me))).criteria

describe('space criteria', () => {
  it('writes one activity line per save that changes it', async () => {
    const id = await createSpaceRow(`Criteria ${String(Date.now())}`, null, me)
    expect(await stored(id)).toBeNull()

    const sentence = 'Software that runs rental properties in India.'
    expect(await set(id, `  ${sentence} `)).toEqual({
      criteria: sentence,
      changed: true,
      reembed: [spaceSource(id)],
    })
    expect(await stored(id)).toBe(sentence)
    expect(await lines(id)).toEqual([{ meta: { from: null, to: sentence } }])

    // The same text again is no save.
    expect((await set(id, sentence)).changed).toBe(false)
    expect(await lines(id)).toHaveLength(1)
    expect(await history(id)).toHaveLength(1)

    const read = await Effect.runPromise(getSpaceProgram(id, me))
    expect(read.criteria).toBe(sentence)
  })

  it('supersedes the live line on a change and keeps the old one', async () => {
    const id = await createSpaceRow(`Change ${String(Date.now())}`, null, me)
    await set(id, 'Climate hardware.')
    await set(id, 'Grid-scale storage.')
    const [first, second] = await history(id)
    expect(first).toMatchObject({
      text: 'Climate hardware.',
      createdBy: me,
      endedBy: me,
    })
    expect(first.endedAt).toBeInstanceOf(Date)
    expect(second).toMatchObject({
      text: 'Grid-scale storage.',
      supersedesId: first.id,
      endedAt: null,
    })
    expect(await stored(id)).toBe('Grid-scale storage.')
  })

  it('clears to null on a blank save, never a placeholder', async () => {
    const id = await createSpaceRow(`Blank ${String(Date.now())}`, null, me)
    await set(id, 'Climate hardware.')
    expect(await set(id, '   ')).toEqual({
      criteria: null,
      changed: true,
      reembed: [spaceSource(id)],
    })
    expect(await stored(id)).toBeNull()
    expect(await lines(id)).toHaveLength(2)
    // The clear ends the line and writes none in its place.
    const rows = await history(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.endedAt).toBeInstanceOf(Date)
    expect((await set(id, '')).changed).toBe(false)
    expect(await history(id)).toHaveLength(1)
  })

  it('refuses a space that does not exist', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(
        setSpaceCriteriaProgram(me, {
          id: '00000000-0000-4000-8000-000000000000',
          criteria: 'x',
        }),
      ),
    )
    expect(failure._tag).toBe('SpaceNotFound')
  })
})
