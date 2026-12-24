import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * What the AI reads at a space, as its window lists it: the mandate, each
 * space's criteria nearest first, the viewer's own memory then the path's
 * then the fund's, and the path's terms (the nearer definition of a word
 * only) before the workspace-wide ones. Every line, none cut for budget.
 * One file, so its spaces, lines and mandate meet no other file's; the
 * cases run in order, the empty memory first.
 */

const fixtures = async () => {
  const { Effect } = await import('effect')
  const { db } = await import('@spaces/db')
  const { entity, mandate, note, space, standingLine, term } =
    await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { spaceReadsProgram } = await import('./space-reads')
  const { setSpaceCriteriaLine, setTermDefinitionLine } =
    await import('../standing/write')

  const me = (await db.select({ id: user.id }).from(user).limit(1)).at(0)
  if (!me) throw new Error('the test seed has no user')
  const tag = randomUUID().slice(0, 8)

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
  const criteria = (spaceId: string, text: string) =>
    db.transaction((tx) => setSpaceCriteriaLine(tx, me.id, spaceId, text))
  const aTerm = async (
    name: string,
    definition: string,
    spaceId: string | null,
  ) => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'term', canonicalName: name })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no term')
    await db.insert(term).values({ entityId: e.id, name, spaceId })
    await db.transaction((tx) =>
      setTermDefinitionLine(tx, me.id, e.id, definition),
    )
    return e.id
  }
  const aUser = async (name: string) => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `reads-${name.toLowerCase()}-${tag}`,
          name,
          email: `reads-${name.toLowerCase()}-${tag}@example.test`,
          role: 'member',
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const reads = (spaceId: string, viewerId = me.id) =>
    Effect.runPromise(spaceReadsProgram(spaceId, { id: viewerId }))
  return {
    db,
    entity,
    mandate,
    note,
    standingLine,
    me,
    tag,
    aSpace,
    aTerm,
    aUser,
    criteria,
    reads,
  }
}

describe('what the AI reads at a space', () => {
  it('reads no memory where none is on the path or the fund’s', async () => {
    const f = await fixtures()
    const top = await f.aSpace('Quiet')
    const leaf = await f.aSpace('Quieter', top)
    await f.criteria(top.id, 'Hush.')

    const r = await f.reads(leaf.id)
    expect(r.memory).toEqual([])
    expect(r.criteria.map((c) => c.text)).toEqual(['Hush.'])
  })

  it('lists a space three levels down’s criteria first, then its parent’s, then the root’s', async () => {
    const f = await fixtures()
    const root = await f.aSpace('Energy')
    const mid = await f.aSpace('Storage', root)
    const leaf = await f.aSpace('Grid', mid)
    await f.criteria(root.id, 'Anything that moves electrons.')
    await f.criteria(mid.id, 'Batteries and beyond.')
    await f.criteria(leaf.id, 'Utility-scale only.')

    const r = await f.reads(leaf.id)
    expect(r.criteria.map((c) => [c.text, c.source])).toEqual([
      ['Utility-scale only.', { kind: 'here' }],
      [
        'Batteries and beyond.',
        { kind: 'space', spaceId: mid.id, name: 'Storage' },
      ],
      [
        'Anything that moves electrons.',
        { kind: 'space', spaceId: root.id, name: 'Energy' },
      ],
    ])
  })

  it('lists the viewer’s own memory first for them alone, then the path’s nearest up, then the fund’s', async () => {
    const f = await fixtures()
    const teammate = await f.aUser('Teammate')
    const top = await f.aSpace('Fintech')
    const leaf = await f.aSpace('Payments', top)
    const at = (minute: number) => new Date(Date.UTC(2026, 8, 1, 0, minute))
    await f.db.insert(f.standingLine).values([
      { kind: 'guidance', text: 'The fund says.', createdAt: at(0) },
      {
        kind: 'guidance',
        spaceId: top.id,
        text: 'Top says.',
        createdAt: at(1),
      },
      {
        kind: 'guidance',
        spaceId: leaf.id,
        text: 'Leaf says.',
        createdAt: at(2),
      },
      { kind: 'guidance', userId: f.me.id, text: 'Mine.', createdAt: at(3) },
      {
        kind: 'guidance',
        userId: teammate,
        text: 'Theirs.',
        createdAt: at(4),
      },
    ])
    const path = [
      ['Leaf says.', { kind: 'here' }],
      ['Top says.', { kind: 'space', spaceId: top.id, name: 'Fintech' }],
      ['The fund says.', { kind: 'fund' }],
    ]

    const mine = await f.reads(leaf.id)
    expect(mine.memory.map((m) => [m.text, m.source])).toEqual([
      ['Mine.', { kind: 'me' }],
      ...path,
    ])
    const theirs = await f.reads(leaf.id, teammate)
    expect(theirs.memory.map((m) => [m.text, m.source])).toEqual([
      ['Theirs.', { kind: 'me' }],
      ...path,
    ])
    expect(theirs.memory.map((m) => m.text)).not.toContain('Mine.')
  })

  it('lists every line, past the twelve an assembly would let in, each whole', async () => {
    const f = await fixtures()
    const s = await f.aSpace('Health')
    const long = `${'w'.repeat(400)}.`
    await f.criteria(s.id, long)
    await f.db.insert(f.standingLine).values(
      Array.from({ length: 14 }, (_, i) => ({
        kind: 'guidance' as const,
        spaceId: s.id,
        text: `Health ${String(i).padStart(2, '0')} ${f.tag}.`,
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, i)),
      })),
    )

    const r = await f.reads(s.id)
    expect(r.criteria.map((c) => c.text)).toEqual([long])
    expect(r.memory.filter((m) => m.text.includes(f.tag))).toHaveLength(14)
  })

  it('lists a word defined on the space and its parent once, the space’s, and the workspace’s terms after the path’s', async () => {
    const f = await fixtures()
    const top = await f.aSpace('Aerospace')
    const leaf = await f.aSpace('Launch', top)
    const away = await f.aSpace('Elsewhere')
    await f.aTerm(`Stage ${f.tag}`, 'A rocket stage.', leaf.id)
    await f.aTerm(`stage ${f.tag}`, 'A funding stage.', top.id)
    await f.aTerm(`Apogee ${f.tag}`, 'The highest point.', top.id)
    await f.aTerm(`ARR ${f.tag}`, 'Annual recurring revenue.', null)
    await f.aTerm(`Moat ${f.tag}`, 'Not ours to read here.', away.id)

    const r = await f.reads(leaf.id)
    const ours = r.terms.filter((t) => t.name.includes(f.tag))
    expect(ours.map((t) => [t.name, t.definition, t.source])).toEqual([
      [`Stage ${f.tag}`, 'A rocket stage.', { kind: 'here' }],
      [
        `Apogee ${f.tag}`,
        'The highest point.',
        { kind: 'space', spaceId: top.id, name: 'Aerospace' },
      ],
      [`ARR ${f.tag}`, 'Annual recurring revenue.', { kind: 'workspace' }],
    ])
  })

  it('reads the mandate as it enters a context: its head line and the start of its text', async () => {
    const f = await fixtures()
    const s = await f.aSpace('Mandated')
    const n = (
      await f.db
        .insert(f.entity)
        .values({ kind: 'note', canonicalName: 'Mandate' })
        .returning({ id: f.entity.id })
    ).at(0)
    if (!n) throw new Error('no note')
    await f.db.insert(f.note).values({
      entityId: n.id,
      title: 'Mandate',
      bodyMd: 'w'.repeat(2500),
      kind: 'note',
      authorId: f.me.id,
      visibility: 'shared',
    })
    await f.db
      .insert(f.mandate)
      .values({ noteEntityId: n.id, stages: ['Seed'], geos: ['IN'] })

    const r = await f.reads(s.id)
    expect(r.mandate?.head).toBe('Stages: Seed. Geos: IN.')
    expect(r.mandate?.text.startsWith('www')).toBe(true)
    expect(r.mandate?.text.length).toBeLessThan(2500)
  })
})
