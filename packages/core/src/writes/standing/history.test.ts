import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * A space's criteria history: every wording it has held, newest first, with
 * who wrote it and the days it stood; a clear followed by a new wording
 * leaves a gap between them; a line the migration carried over has no
 * author. The live row begins the day the space page's re-check offer reads.
 */

const fixtures = async () => {
  const { db } = await import('@spaces/db')
  const { entity, space, standingLine } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { setSpaceCriteriaLine } = await import('./write')
  const { criteriaHistoryOn, lineHistory } = await import('./read')
  const { historyRows } = await import('../../standing/history')
  const tag = randomUUID().slice(0, 8)

  const aUser = async (name: string) => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `history-${name.toLowerCase()}-${tag}`,
          name,
          email: `history-${name.toLowerCase()}-${tag}@example.test`,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const aSpace = async (name: string) => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'space', canonicalName: name })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no space')
    const slug = `${name.toLowerCase()}_${tag}`
    await db
      .insert(space)
      .values({ entityId: e.id, parentId: null, slug, path: slug })
    return e.id
  }
  // Each write stamps its own instant; a pause keeps two writes from
  // sharing a millisecond, so newest first is one order.
  const set = async (actor: string | null, spaceId: string, text: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await db.transaction((tx) => setSpaceCriteriaLine(tx, actor, spaceId, text))
  }
  const migrated = (spaceId: string, text: string, createdAt: Date) =>
    db
      .insert(standingLine)
      .values({ kind: 'criteria', spaceId, text, createdBy: null, createdAt })
  const history = async (spaceId: string) =>
    historyRows(await lineHistory(db, { spaceId }))
  /** The live line's start, as the space page's re-check offer reads it. */
  const lineSince = async (spaceId: string) =>
    (await criteriaHistoryOn(db, [spaceId]))
      .find((l) => l.endedAt === null)
      ?.createdAt.toISOString() ?? null
  return { aUser, aSpace, set, migrated, history, lineSince }
}

describe('a space’s criteria history', () => {
  it('lists a twice-changed wording as three rows, newest first, with authors and days', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const energy = await f.aSpace('Energy')
    const other = await f.aSpace('Other')
    await f.set(ana, energy, 'Grid batteries.')
    await f.set(bo, energy, 'Grid and home batteries.')
    await f.set(ana, energy, 'Any battery chemistry.')
    await f.set(ana, other, 'Not this one.')

    const rows = await f.history(energy)
    expect(
      rows.map((r) =>
        r.kind === 'wording' ? [r.text, r.author, r.to === null] : r.kind,
      ),
    ).toEqual([
      ['Any battery chemistry.', 'Ana', true],
      ['Grid and home batteries.', 'Bo', false],
      ['Grid batteries.', 'Ana', false],
    ])
    // A change ends the old wording the moment the new one begins.
    const [live, middle, first] = [rows.at(0), rows.at(1), rows.at(2)]
    if (
      live?.kind !== 'wording' ||
      middle?.kind !== 'wording' ||
      first?.kind !== 'wording'
    )
      throw new Error('expected three wordings')
    expect(middle.to).toBe(live.from)
    expect(first.to).toBe(middle.from)
    expect(live.from).toBe(await f.lineSince(energy))
  })

  it('puts the stretch with no criteria between a clear and the next wording', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    await f.set(ana, energy, 'Grid batteries.')
    const bo = await f.aUser('Bo')
    await f.set(bo, energy, '')
    await f.set(ana, energy, 'Home batteries.')

    const rows = await f.history(energy)
    expect(rows.map((r) => r.kind)).toEqual(['wording', 'gap', 'wording'])
    const [live, gap, cleared] = [rows.at(0), rows.at(1), rows.at(2)]
    if (
      live?.kind !== 'wording' ||
      gap?.kind !== 'gap' ||
      cleared?.kind !== 'wording'
    )
      throw new Error('expected a gap between two wordings')
    expect(gap.author).toBe('Bo')
    expect(gap.from).toBe(cleared.to)
    expect(gap.to).toBe(live.from)
    expect(live.from).toBe(await f.lineSince(energy))
  })

  it('shows a migrated line with its days and no author', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    await f.migrated(energy, 'Carried over.', new Date('2026-06-01T00:00:00Z'))
    await f.set(ana, energy, 'Written since.')

    const rows = await f.history(energy)
    expect(rows.at(1)).toMatchObject({
      kind: 'wording',
      text: 'Carried over.',
      author: null,
      from: '2026-06-01T00:00:00.000Z',
    })
    expect(rows.at(0)).toMatchObject({ text: 'Written since.', author: 'Ana' })
  })

  it('reads nothing for a space that never had criteria', async () => {
    const f = await fixtures()
    expect(await f.history(await f.aSpace('Empty'))).toEqual([])
  })
})
