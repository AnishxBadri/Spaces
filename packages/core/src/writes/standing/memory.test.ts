import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Effect as Program } from 'effect'

/**
 * The memory writer: remember, change, forget and share, by the acting
 * member. Any member writes the fund's and a space's memory; a personal
 * line is its owner's alone and `Not found` for anyone else, an admin
 * included. A space must be live.
 */

const ASOF = '2026-09-10T00:00:00Z'

const fixtures = async () => {
  const { Effect, Exit, Cause } = await import('effect')
  const { db } = await import('@spaces/db')
  const { eq } = await import('drizzle-orm')
  const { entity, space, standingLine } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const memory = await import('./memory')
  const { assembleProgram } = await import('../context/assemble')
  const { SimilarLaneEmpty } = await import('../../context/similar-lane')
  const tag = randomUUID().slice(0, 8)

  const aUser = async (name: string, role = 'member') => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `memory-${name.toLowerCase()}-${tag}`,
          name,
          email: `memory-${name.toLowerCase()}-${tag}@example.test`,
          role,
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
  const archive = (spaceId: string) =>
    db
      .update(space)
      .set({ archivedAt: new Date() })
      .where(eq(space.entityId, spaceId))
  const company = async () => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'company', canonicalName: `Co ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no company')
    return e.id
  }
  const run = <TValue, TError>(program: Program.Effect<TValue, TError>) =>
    Effect.runPromise(program)
  /** The refusal's sentence, or null when the program succeeded. */
  const refusal = async <TValue, TError>(
    program: Program.Effect<TValue, TError>,
  ): Promise<string | null> => {
    const exit = await Effect.runPromiseExit(program)
    if (Exit.isSuccess(exit)) return null
    const failure = Cause.squash(exit.cause)
    return failure instanceof Error ? failure.message : String(failure)
  }
  const line = async (id: string) =>
    (await db.select().from(standingLine).where(eq(standingLine.id, id))).at(0)
  const liveAt = (spaceId: string | null, userId: string | null) =>
    db
      .select()
      .from(standingLine)
      .then((rows) =>
        rows.filter(
          (r) =>
            r.kind === 'guidance' &&
            r.endedAt === null &&
            r.spaceId === spaceId &&
            r.userId === userId,
        ),
      )
  const context = (entityId: string, userId: string) =>
    run(
      assembleProgram(
        { entityId },
        {
          user: { id: userId },
          audience: 'asker',
          asOf: ASOF,
          budgetChars: 20000,
        },
      ).pipe(Effect.provide(SimilarLaneEmpty)),
    )
  return {
    tag,
    aUser,
    aSpace,
    archive,
    company,
    run,
    refusal,
    line,
    liveAt,
    context,
    ...memory,
  }
}

describe('the memory writer', () => {
  it('remembers a sentence for the fund, and the next context for any record carries it', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const sentence = `We never lead a round ${f.tag}.`
    const { line, written } = await f.run(
      f.rememberProgram(ana, { kind: 'fund' }, `  ${sentence}  `),
    )
    expect(written).toBe(true)
    expect(line).toMatchObject({
      text: sentence,
      spaceId: null,
      userId: null,
      createdBy: ana,
    })

    const bo = await f.aUser('Bo')
    const ctx = await f.context(await f.company(), bo)
    expect(ctx.items.map((i) => i.text)).toContain(
      `Memory · the fund: ${sentence}`,
    )
  })

  it('writes the same sentence once, ignoring case and surrounding space', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    const first = await f.run(
      f.rememberProgram(
        ana,
        { kind: 'space', spaceId: energy },
        'Prefer grid batteries.',
      ),
    )
    const again = await f.run(
      f.rememberProgram(
        ana,
        { kind: 'space', spaceId: energy },
        '  PREFER grid batteries.  ',
      ),
    )
    expect(again).toEqual({ line: first.line, written: false })
    expect(await f.liveAt(energy, null)).toHaveLength(1)
  })

  it('refuses an empty sentence and one past 280 characters, in a plain sentence', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    expect(
      await f.refusal(f.rememberProgram(ana, { kind: 'fund' }, '   ')),
    ).toBe('Write the sentence to remember.')
    expect(
      await f.refusal(
        f.rememberProgram(ana, { kind: 'fund' }, 'x'.repeat(281)),
      ),
    ).toBe('Keep it to 280 characters or fewer.')
    expect(
      await f.refusal(
        f.rememberProgram(ana, { kind: 'mine' }, `${'y'.repeat(280)}  `),
      ),
    ).toBeNull()
  })

  it('changes a line: the old one ends with its author and day, and one line is live', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const energy = await f.aSpace('Energy')
    const place = { kind: 'space' as const, spaceId: energy }
    const old = await f.run(
      f.rememberProgram(ana, place, 'We lead only at seed.'),
    )
    const changed = await f.run(
      f.changeMemoryProgram(bo, old.line.id, 'We never lead a round.'),
    )
    expect(changed.written).toBe(true)
    expect(changed.line).toMatchObject({
      text: 'We never lead a round.',
      spaceId: energy,
      createdBy: bo,
      supersedesId: old.line.id,
    })
    const ended = await f.line(old.line.id)
    expect(ended).toMatchObject({
      text: 'We lead only at seed.',
      createdBy: ana,
      createdAt: old.line.createdAt,
      endedBy: bo,
    })
    expect(ended?.endedAt).not.toBeNull()
    const live = await f.liveAt(energy, null)
    expect(live.map((l) => l.text)).toEqual(['We never lead a round.'])

    // The ended line takes no second change.
    expect(
      await f.refusal(f.changeMemoryProgram(bo, old.line.id, 'Again.')),
    ).toBe('That memory was changed or forgotten since.')
  })

  it('forgets a line: it ends, by the member, and stays', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const { line } = await f.run(
      f.rememberProgram(ana, { kind: 'fund' }, `Forget me ${f.tag}.`),
    )
    await f.run(f.forgetMemoryProgram(bo, line.id))
    const ended = await f.line(line.id)
    expect(ended).toMatchObject({ createdBy: ana, endedBy: bo })
    expect(ended?.endedAt).not.toBeNull()
  })

  it('shares a personal line: it ends and the shared one is written, signed by the sharer', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    const mine = await f.run(
      f.rememberProgram(ana, { kind: 'mine' }, 'Ask about churn first.'),
    )
    expect(mine.line.userId).toBe(ana)
    const shared = await f.run(
      f.shareMemoryProgram(ana, mine.line.id, {
        kind: 'space',
        spaceId: energy,
      }),
    )
    expect(shared.written).toBe(true)
    expect(shared.line).toMatchObject({
      text: 'Ask about churn first.',
      spaceId: energy,
      userId: null,
      createdBy: ana,
    })
    const personal = await f.line(mine.line.id)
    expect(personal?.endedAt).not.toBeNull()
    expect(personal?.endedBy).toBe(ana)
    expect(await f.liveAt(null, ana)).toHaveLength(0)
  })

  it('shares in one transaction: an archived space refuses and the personal line stays live', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const gone = await f.aSpace('Gone')
    await f.archive(gone)
    const mine = await f.run(
      f.rememberProgram(ana, { kind: 'mine' }, 'Keep me.'),
    )
    expect(
      await f.refusal(
        f.shareMemoryProgram(ana, mine.line.id, {
          kind: 'space',
          spaceId: gone,
        }),
      ),
    ).toBe('That space is archived.')
    expect((await f.line(mine.line.id))?.endedAt).toBeNull()
  })

  it('answers Not found to another member and to an admin on someone’s personal line', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const root = await f.aUser('Root', 'admin')
    const { line } = await f.run(
      f.rememberProgram(ana, { kind: 'mine' }, 'Mine alone.'),
    )
    for (const other of [bo, root]) {
      expect(
        await f.refusal(f.changeMemoryProgram(other, line.id, 'Theirs now.')),
      ).toBe('Not found')
      expect(await f.refusal(f.forgetMemoryProgram(other, line.id))).toBe(
        'Not found',
      )
      expect(
        await f.refusal(f.shareMemoryProgram(other, line.id, { kind: 'fund' })),
      ).toBe('Not found')
    }
    // A line that is not personal is nobody's own to share.
    const fund = await f.run(
      f.rememberProgram(ana, { kind: 'fund' }, `Fund ${f.tag}.`),
    )
    expect(
      await f.refusal(
        f.shareMemoryProgram(ana, fund.line.id, { kind: 'fund' }),
      ),
    ).toBe('Not found')
    expect((await f.line(line.id))?.endedAt).toBeNull()
  })

  it('refuses an archived space, for remembering and for changing', async () => {
    const f = await fixtures()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    const { line } = await f.run(
      f.rememberProgram(
        ana,
        { kind: 'space', spaceId: energy },
        'Before it went.',
      ),
    )
    await f.archive(energy)
    expect(
      await f.refusal(
        f.rememberProgram(ana, { kind: 'space', spaceId: energy }, 'After.'),
      ),
    ).toBe('That space is archived.')
    expect(await f.refusal(f.changeMemoryProgram(ana, line.id, 'After.'))).toBe(
      'That space is archived.',
    )
  })
})
