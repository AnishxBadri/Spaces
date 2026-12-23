import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Effect as Program } from 'effect'

/**
 * The `guidance_line` suggestion: an offered memory accepts through the
 * memory writer, by the accepter and with the offer on the line; one naming
 * a line to replace changes that line. Any member decides an offer for the
 * fund or a space; only its person decides a personal one.
 */

async function setup() {
  const { Effect, Exit, Cause } = await import('effect')
  const { db } = await import('@spaces/db')
  const { eq } = await import('drizzle-orm')
  const { entity, space, standingLine } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { proposeMemoryProgram } =
    await import('@spaces/core/writes/suggestions/propose')
  const { rememberProgram } =
    await import('@spaces/core/writes/standing/memory')
  const { acceptProgram, rejectProgram, suggestionMessage } =
    await import('./propose')
  const tag = randomUUID().slice(0, 8)

  const aUser = async (name: string, role = 'member') => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `offer-${name.toLowerCase()}-${tag}`,
          name,
          email: `offer-${name.toLowerCase()}-${tag}@example.test`,
          role,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const aSpace = async (
    name: string,
    parent?: { id: string; path: string },
  ) => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'space', canonicalName: name })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no space')
    const slug = `${name.toLowerCase()}_${tag}`
    const path = parent ? `${parent.path}.${slug}` : slug
    await db
      .insert(space)
      .values({ entityId: e.id, parentId: parent?.id ?? null, slug, path })
    return { id: e.id, path }
  }
  const archive = (spaceId: string) =>
    db
      .update(space)
      .set({ archivedAt: new Date() })
      .where(eq(space.entityId, spaceId))
  const run = <TValue, TError>(program: Program.Effect<TValue, TError>) =>
    Effect.runPromise(program)
  const refusal = async <TValue, TError>(
    program: Program.Effect<TValue, TError>,
  ): Promise<string | null> => {
    const exit = await Effect.runPromiseExit(program)
    return Exit.isSuccess(exit)
      ? null
      : suggestionMessage(Cause.squash(exit.cause))
  }
  const line = async (id: string) =>
    (await db.select().from(standingLine).where(eq(standingLine.id, id))).at(0)
  const as = (id: string) => ({ type: 'user' as const, id })
  return {
    tag,
    aUser,
    aSpace,
    archive,
    run,
    refusal,
    line,
    as,
    proposeMemoryProgram,
    rememberProgram,
    acceptProgram,
    rejectProgram,
  }
}

describe('an offered memory', () => {
  it('accepted for a space writes the line by the accepter, the offer linked', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const energy = await f.aSpace('Energy')
    const storage = await f.aSpace('Storage', energy)
    const offer = await f.run(
      f.proposeMemoryProgram({
        text: 'Prefer grid batteries.',
        for: { kind: 'space', spaceId: storage.id },
        proposedBy: { type: 'system' },
      }),
    )
    expect(offer.entityId).toBe(storage.id)
    expect(offer.payload).toEqual({
      text: 'Prefer grid batteries.',
      for: {
        kind: 'space',
        spaceId: storage.id,
        label: 'Energy › Storage',
      },
    })

    const accepted = await f.run(f.acceptProgram(offer.id, f.as(ana)))
    if (accepted.kind !== 'guidance_line') throw new Error('expected memory')
    expect(accepted.written).toBe(true)
    expect(accepted.suggestion).toMatchObject({
      status: 'accepted',
      decidedBy: ana,
    })
    expect(await f.line(accepted.lineId)).toMatchObject({
      kind: 'guidance',
      text: 'Prefer grid batteries.',
      spaceId: storage.id,
      userId: null,
      createdBy: ana,
      suggestionId: offer.id,
      endedAt: null,
    })
  })

  it('accepted with a line to replace supersedes it', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const old = await f.run(
      f.rememberProgram(
        ana,
        { kind: 'fund' },
        `We lead only at seed ${f.tag}.`,
      ),
    )
    const offer = await f.run(
      f.proposeMemoryProgram({
        text: `We never lead a round ${f.tag}.`,
        for: { kind: 'fund' },
        replacesId: old.line.id,
        proposedBy: { type: 'system' },
      }),
    )
    expect(offer.entityId).toBeNull()

    const accepted = await f.run(f.acceptProgram(offer.id, f.as(bo)))
    if (accepted.kind !== 'guidance_line') throw new Error('expected memory')
    expect(await f.line(accepted.lineId)).toMatchObject({
      text: `We never lead a round ${f.tag}.`,
      createdBy: bo,
      suggestionId: offer.id,
      supersedesId: old.line.id,
    })
    const ended = await f.line(old.line.id)
    expect(ended).toMatchObject({ createdBy: ana, endedBy: bo })
    expect(ended?.endedAt).not.toBeNull()
  })

  it('is validated again at accept: a space archived or a line ended since refuses, and the offer stays open', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const gone = await f.aSpace('Gone')
    const offer = await f.run(
      f.proposeMemoryProgram({
        text: 'Too late.',
        for: { kind: 'space', spaceId: gone.id },
        proposedBy: { type: 'system' },
      }),
    )
    await f.archive(gone.id)
    expect(await f.refusal(f.acceptProgram(offer.id, f.as(ana)))).toBe(
      'That space is archived.',
    )

    const old = await f.run(
      f.rememberProgram(ana, { kind: 'fund' }, `Old ${f.tag}.`),
    )
    const replacing = await f.run(
      f.proposeMemoryProgram({
        text: `New ${f.tag}.`,
        for: { kind: 'fund' },
        replacesId: old.line.id,
        proposedBy: { type: 'system' },
      }),
    )
    const { changeMemoryProgram } =
      await import('@spaces/core/writes/standing/memory')
    await f.run(changeMemoryProgram(ana, old.line.id, `Newer ${f.tag}.`))
    expect(await f.refusal(f.acceptProgram(replacing.id, f.as(ana)))).toBe(
      'That memory was changed or forgotten since.',
    )
    // Both stay open: a refusal rolls the accept back.
    const { db } = await import('@spaces/db')
    const { suggestion } = await import('@spaces/db/schema')
    const { inArray } = await import('drizzle-orm')
    const rows = await db
      .select({ status: suggestion.status })
      .from(suggestion)
      .where(inArray(suggestion.id, [offer.id, replacing.id]))
    expect(rows.map((r) => r.status)).toEqual(['open', 'open'])
  })

  it('personal: only its person accepts or dismisses; anyone else, an admin included, is told it does not exist', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const bo = await f.aUser('Bo')
    const root = await f.aUser('Root', 'admin')
    const offer = await f.run(
      f.proposeMemoryProgram({
        text: 'Answer me in bullet points.',
        for: { kind: 'person', userId: ana },
        proposedBy: { type: 'system' },
      }),
    )
    for (const other of [bo, root]) {
      expect(await f.refusal(f.acceptProgram(offer.id, f.as(other)))).toBe(
        'That suggestion no longer exists',
      )
      expect(await f.refusal(f.rejectProgram(offer.id, f.as(other)))).toBe(
        'That suggestion no longer exists',
      )
    }
    const accepted = await f.run(f.acceptProgram(offer.id, f.as(ana)))
    if (accepted.kind !== 'guidance_line') throw new Error('expected memory')
    expect(await f.line(accepted.lineId)).toMatchObject({
      userId: ana,
      createdBy: ana,
      spaceId: null,
      suggestionId: offer.id,
    })
  })

  it('dismissed is remembered: the row closes rejected and writes nothing', async () => {
    const f = await setup()
    const ana = await f.aUser('Ana')
    const offer = await f.run(
      f.proposeMemoryProgram({
        text: `Never mind ${f.tag}.`,
        for: { kind: 'fund' },
        proposedBy: { type: 'system' },
      }),
    )
    const closed = await f.run(f.rejectProgram(offer.id, f.as(ana)))
    expect(closed).toMatchObject({ status: 'rejected', decidedBy: ana })
    expect(await f.refusal(f.acceptProgram(offer.id, f.as(ana)))).toBe(
      'This suggestion was already rejected',
    )
  })
})
