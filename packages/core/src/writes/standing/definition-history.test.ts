import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * A term's definition history: the same read a space's criteria use, asked
 * for a term. Every wording newest first, with who wrote it and the days it
 * stood; a clear followed by a new wording leaves a gap; a carried-over line
 * has no author. The live row begins the instant the term page prints.
 */

const fixtures = async () => {
  const { db } = await import('@spaces/db')
  const { entity, standingLine, term } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { eq } = await import('drizzle-orm')
  const { setTermDefinitionLine } = await import('./write')
  const { lineHistory, liveDefinitionSince } = await import('./read')
  const { historyRows } = await import('../../standing/history')
  const tag = randomUUID().slice(0, 8)

  const aUser = async (name: string) => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `definition-${name.toLowerCase()}-${tag}`,
          name,
          email: `definition-${name.toLowerCase()}-${tag}@example.test`,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const aTerm = async (name: string) => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'term', canonicalName: name })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no term')
    await db.insert(term).values({ entityId: e.id, name, aliases: [] })
    return e.id
  }
  // Each write stamps its own instant; a pause keeps two writes from
  // sharing a millisecond, so newest first is one order.
  const set = async (actor: string | null, termId: string, text: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await db.transaction((tx) => setTermDefinitionLine(tx, actor, termId, text))
  }
  const migrated = (termId: string, text: string, createdAt: Date) =>
    db
      .insert(standingLine)
      .values({ kind: 'definition', termId, text, createdBy: null, createdAt })
  const history = async (termId: string) =>
    historyRows(await lineHistory(db, { termId }))
  /** The live definition's start, as the term page reads it. */
  const since = async (termId: string) =>
    (
      await db
        .select({ since: liveDefinitionSince(term.entityId) })
        .from(term)
        .where(eq(term.entityId, termId))
    ).at(0)?.since ?? null
  return { aUser, aTerm, set, migrated, history, since }
}

describe('a term’s definition history', () => {
  it('lists a twice-changed definition newest first, with authors and days', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const arr = await f.aTerm('ARR')
    const pue = await f.aTerm('PUE')
    await f.set(ana, arr, 'Annual recurring revenue.')
    await f.set(bo, arr, 'Annualised contracted revenue.')
    await f.set(ana, arr, 'Twelve times this month’s recurring revenue.')
    await f.set(ana, pue, 'Not this one.')

    const rows = await f.history(arr)
    expect(
      rows.map((r) =>
        r.kind === 'wording' ? [r.text, r.author, r.to === null] : r.kind,
      ),
    ).toEqual([
      ['Twelve times this month’s recurring revenue.', 'Ana', true],
      ['Annualised contracted revenue.', 'Bo', false],
      ['Annual recurring revenue.', 'Ana', false],
    ])
    const [live, middle] = [rows.at(0), rows.at(1)]
    if (live?.kind !== 'wording' || middle?.kind !== 'wording')
      throw new Error('expected wordings')
    expect(middle.to).toBe(live.from)
    expect(live.from).toBe(await f.since(arr))
  })

  it('puts the stretch with no definition between a clear and the next wording', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const arr = await f.aTerm('ARR')
    await f.set(ana, arr, 'Annual recurring revenue.')
    const bo = await f.aUser('Bo')
    await f.set(bo, arr, '')
    expect(await f.since(arr)).toBeNull()
    await f.set(ana, arr, 'Annualised recurring revenue.')

    const rows = await f.history(arr)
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
    expect(live.from).toBe(await f.since(arr))
  })

  it('shows a carried-over definition with its days and no author', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const arr = await f.aTerm('ARR')
    await f.migrated(arr, 'Carried over.', new Date('2026-06-01T00:00:00Z'))
    expect(await f.since(arr)).toBe('2026-06-01T00:00:00.000Z')
    await f.set(ana, arr, 'Written since.')

    const rows = await f.history(arr)
    expect(rows.at(1)).toMatchObject({
      kind: 'wording',
      text: 'Carried over.',
      author: null,
      from: '2026-06-01T00:00:00.000Z',
    })
    expect(rows.at(0)).toMatchObject({ text: 'Written since.', author: 'Ana' })
  })

  it('reads nothing, and no day, for a term never defined', async () => {
    const f = await fixtures()
    const bare = await f.aTerm('Bare')
    expect(await f.history(bare)).toEqual([])
    expect(await f.since(bare)).toBeNull()
  })
})
