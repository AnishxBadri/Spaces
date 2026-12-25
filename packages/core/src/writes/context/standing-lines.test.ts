import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * A record reads the standing lines of every space on its paths: each live
 * space's criteria nearest first, the asker's own memory, each space's,
 * then the fund's, and the mandate cut to its half of the standing share.
 * A context built for a shared result reads no person's memory, and the
 * output check refuses one that slips through.
 * One file, so its spaces, lines and mandate meet no other file's.
 */

const ASOF = '2026-09-10T00:00:00Z'

const fixtures = async () => {
  const { Effect } = await import('effect')
  const { db } = await import('@spaces/db')
  const { entity, entitySpace, space, standingLine } =
    await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { assembleProgram } = await import('./assemble')
  const { recordContextProgram } = await import('./record')
  const { resolveRefsProgram } = await import('./names')
  const { setSpaceCriteriaLine } = await import('../standing/write')
  const { SimilarLaneEmpty } = await import('../../context/similar-lane')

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
  const company = async (name: string, filed: ReadonlyArray<string>) => {
    const e = (
      await db
        .insert(entity)
        .values({ kind: 'company', canonicalName: `${name} ${tag}` })
        .returning({ id: entity.id })
    ).at(0)
    if (!e) throw new Error('no company')
    for (const spaceId of filed)
      await db
        .insert(entitySpace)
        .values({ entityId: e.id, spaceId, source: 'manual' })
    return e.id
  }
  const assemble = (
    entityId: string,
    userId = me.id,
    audience: 'asker' | 'shared' = 'asker',
  ) =>
    Effect.runPromise(
      assembleProgram(
        { entityId },
        { user: { id: userId }, audience, asOf: ASOF, budgetChars: 8000 },
      ).pipe(Effect.provide(SimilarLaneEmpty)),
    )
  const aUser = async (name: string, role = 'member') => {
    const u = (
      await db
        .insert(user)
        .values({
          id: `lines-${name.toLowerCase()}-${tag}`,
          name,
          email: `lines-${name.toLowerCase()}-${tag}@example.test`,
          role,
        })
        .returning({ id: user.id })
    ).at(0)
    if (!u) throw new Error('no user')
    return u.id
  }
  const context = (entityId: string) =>
    Effect.runPromise(
      recordContextProgram({
        entityId,
        user: { id: me.id },
        audience: 'asker',
        asOf: ASOF,
        budgetChars: 8000,
      }).pipe(Effect.provide(SimilarLaneEmpty)),
    )
  const resolve = (refs: ReadonlyArray<string>) =>
    Effect.runPromise(resolveRefsProgram(refs))
  return {
    db,
    entity,
    standingLine,
    user,
    aUser,
    me,
    tag,
    aSpace,
    criteria,
    company,
    assemble,
    context,
    resolve,
  }
}

const ofKind = (
  items: ReadonlyArray<{ kind: string; text: string; ref: string }>,
  kind: string,
) => items.filter((i) => i.kind === kind)

describe('a record’s standing lines', () => {
  it('reads the criteria of every space on its path, nearest first, labelled and citable', async () => {
    const f = await fixtures()
    const a = await f.aSpace('Energy')
    const b = await f.aSpace('Storage', a)
    const c = await f.aSpace('Grid', b)
    await f.criteria(a.id, 'Anything that moves electrons.')
    await f.criteria(b.id, 'Batteries and beyond.')
    await f.criteria(c.id, 'Utility-scale only.')
    const co = await f.company('Gridco', [c.id])

    const ctx = await f.context(co)
    const lines = ofKind(ctx.items, 'criteria')
    expect(lines.map((l) => l.text)).toEqual([
      'Criteria · Energy › Storage › Grid: Utility-scale only.',
      'Criteria · Energy › Storage: Batteries and beyond.',
      'Criteria · Energy: Anything that moves electrons.',
    ])
    expect(
      ctx.items.filter((i) => i.kind === 'criteria').map((i) => i.cite),
    ).toEqual([
      'Criteria · Energy › Storage › Grid',
      'Criteria · Energy › Storage',
      'Criteria · Energy',
    ])

    // A changed line ends the old one; its ref still resolves.
    const old = lines.at(0)?.ref ?? ''
    await f.criteria(c.id, 'Utility-scale and behind the meter.')
    const [ended] = await f.resolve([old])
    expect(ended).toMatchObject({
      label: 'Criteria · Energy › Storage › Grid',
      missing: false,
      entityId: c.id,
    })
    const now = ofKind((await f.assemble(co)).items, 'criteria')
    expect(now.at(0)?.text).toBe(
      'Criteria · Energy › Storage › Grid: Utility-scale and behind the meter.',
    )
    expect(now.at(0)?.ref).not.toBe(old)
  })

  it('reads both paths of a record filed under two roots, a shared ancestor once', async () => {
    const f = await fixtures()
    const a = await f.aSpace('Climate')
    const b = await f.aSpace('Carbon', a)
    const d = await f.aSpace('Water', a)
    const q = await f.aSpace('Deeptech')
    for (const [s, text] of [
      [a, 'A'],
      [b, 'B'],
      [d, 'D'],
      [q, 'Q'],
    ] as const)
      await f.criteria(s.id, `Criteria of ${text}.`)
    const co = await f.company('Twoco', [b.id, d.id, q.id])

    const lines = ofKind((await f.assemble(co)).items, 'criteria')
    expect(lines.map((l) => l.text.split(': ').at(1))).toEqual([
      'Criteria of B.',
      'Criteria of D.',
      'Criteria of Q.',
      'Criteria of A.',
    ])
  })

  it('enters twelve lines at most from a path holding thirteen', async () => {
    const f = await fixtures()
    const x = await f.aSpace('Health')
    const y = await f.aSpace('Diagnostics', x)
    await f.criteria(x.id, 'Care.')
    await f.criteria(y.id, 'Tests.')
    // Guidance on a space has no writer yet; a fixture inserts it.
    await f.db.insert(f.standingLine).values(
      Array.from({ length: 11 }, (_, i) => ({
        kind: 'guidance' as const,
        spaceId: y.id,
        text: `Guidance ${String(i).padStart(2, '0')}.`,
        createdAt: new Date(Date.UTC(2026, 8, 1, 0, i)),
      })),
    )
    const co = await f.company('Labco', [y.id])

    const r = await f.assemble(co)
    const lines = r.items.filter(
      (i) => i.kind === 'criteria' || i.kind === 'guidance',
    )
    expect(lines).toHaveLength(12)
    expect(lines.at(-1)?.text).toBe(
      'Memory · Health › Diagnostics: Guidance 09.',
    )
    expect(
      r.dropped.filter((d) => d.reason === 'standing_budget'),
    ).toHaveLength(1)
  })

  it('reads a 2,000-character mandate at the default budget, cut to fit', async () => {
    const f = await fixtures()
    const { mandate, note } = await import('@spaces/db/schema')
    const n = (
      await f.db
        .insert(f.entity)
        .values({ kind: 'note', canonicalName: 'Mandate' })
        .returning({ id: f.entity.id })
    ).at(0)
    if (!n) throw new Error('no note')
    await f.db.insert(note).values({
      entityId: n.id,
      title: 'Mandate',
      bodyMd: 'w'.repeat(2000),
      kind: 'note',
      authorId: f.me.id,
      visibility: 'shared',
    })
    await f.db
      .insert(mandate)
      .values({ noteEntityId: n.id, stages: ['Seed'], geos: ['IN'] })
    const co = await f.company('Mandco', [])

    const m = ofKind((await f.assemble(co)).items, 'mandate').at(0)
    expect(m?.text.startsWith('Mandate: Stages: Seed. Geos: IN.\nwww')).toBe(
      true,
    )
    // Half of the 2,400 the default 8,000 reserves.
    expect(m?.text.length).toBe(1200)
  })

  it('reads the asker’s memory, then each space’s nearest up, then the fund’s, and no one else’s', async () => {
    const f = await fixtures()
    const teammate = await f.aUser('Teammate')
    const admin = await f.aUser('Admin', 'admin')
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
      {
        kind: 'guidance',
        userId: teammate,
        text: 'Theirs.',
        createdAt: at(3),
      },
      { kind: 'guidance', userId: f.me.id, text: 'Mine.', createdAt: at(4) },
    ])
    const co = await f.company('Payco', [leaf.id])
    const spaces = [
      'Memory · Fintech › Payments: Leaf says.',
      'Memory · Fintech: Top says.',
      'Memory · the fund: The fund says.',
    ]

    const mine = await f.assemble(co)
    expect(ofKind(mine.items, 'guidance').map((g) => g.text)).toEqual([
      'Memory · yours: Mine.',
      ...spaces,
    ])
    const theirs = await f.assemble(co, teammate)
    expect(ofKind(theirs.items, 'guidance').map((g) => g.text)).toEqual([
      'Memory · yours: Theirs.',
      ...spaces,
    ])
    // An admin reads nobody's memory but their own.
    const admins = await f.assemble(co, admin)
    expect(ofKind(admins.items, 'guidance').map((g) => g.text)).toEqual(spaces)

    // Built for a shared result, the asker's own stays out.
    const shared = await f.assemble(co, f.me.id, 'shared')
    expect(ofKind(shared.items, 'guidance').map((g) => g.text)).toEqual(spaces)

    // A cited line reads Memory, never its storage words.
    const refs = ofKind(mine.items, 'guidance').map((g) => g.ref)
    expect((await f.resolve(refs)).map((r) => r.label)).toEqual([
      'Memory · yours',
      'Memory · Fintech › Payments',
      'Memory · Fintech',
      'Memory · the fund',
    ])

    // Deterministic on (data, asOf, user).
    expect(await f.assemble(co)).toEqual(mine)
  })

  it('reads a space subject’s path memory nearest first, then the fund’s, the asker’s own only for them', async () => {
    const f = await fixtures()
    const top = await f.aSpace('Energy')
    const mid = await f.aSpace('Storage', top)
    const leaf = await f.aSpace('Thermal', mid)
    await f.criteria(top.id, 'Electrons.')
    await f.criteria(mid.id, 'Batteries.')
    const at = (minute: number) => new Date(Date.UTC(2026, 8, 1, 0, minute))
    await f.db.insert(f.standingLine).values([
      { kind: 'guidance', text: `Fund ${f.tag}.`, createdAt: at(0) },
      {
        kind: 'guidance',
        spaceId: top.id,
        text: `Top ${f.tag}.`,
        createdAt: at(1),
      },
      {
        kind: 'guidance',
        spaceId: mid.id,
        text: `Mid ${f.tag}.`,
        createdAt: at(2),
      },
      {
        kind: 'guidance',
        spaceId: leaf.id,
        text: `Below ${f.tag}.`,
        createdAt: at(3),
      },
      {
        kind: 'guidance',
        userId: f.me.id,
        text: `Mine ${f.tag}.`,
        createdAt: at(4),
      },
    ])

    const asked = await f.assemble(mid.id)
    expect(ofKind(asked.items, 'criteria').map((c) => c.text)).toEqual([
      'Criteria · Energy: Electrons.',
    ])
    // Earlier cases' fund and personal lines are in the table too.
    const ours = (
      items: ReadonlyArray<{ kind: string; text: string; ref: string }>,
    ) =>
      ofKind(items, 'guidance')
        .map((g) => g.text)
        .filter((text) => text.includes(f.tag))
    expect(ours(asked.items)).toEqual([
      `Memory · yours: Mine ${f.tag}.`,
      `Memory · Energy › Storage: Mid ${f.tag}.`,
      `Memory · Energy: Top ${f.tag}.`,
      `Memory · the fund: Fund ${f.tag}.`,
    ])
    const shared = await f.assemble(mid.id, f.me.id, 'shared')
    expect(ours(shared.items)).toEqual([
      `Memory · Energy › Storage: Mid ${f.tag}.`,
      `Memory · Energy: Top ${f.tag}.`,
      `Memory · the fund: Fund ${f.tag}.`,
    ])
  })

  it('refuses a person’s memory forced into a shared context, or into anyone else’s', async () => {
    const f = await fixtures()
    const { Effect } = await import('effect')
    const { rankChecked } = await import('./spaces')
    const { ref } = await import('../../context/ref')
    const teammate = await f.aUser('Other')
    const admin = await f.aUser('Boss', 'admin')
    const line = (
      await f.db
        .insert(f.standingLine)
        .values({ kind: 'guidance', userId: f.me.id, text: 'Mine.' })
        .returning({ id: f.standingLine.id })
    ).at(0)
    if (!line) throw new Error('no line')
    const forced = [
      {
        ref: ref.line(line.id),
        kind: 'guidance' as const,
        text: 'Memory · yours: Mine.',
        entityIds: [],
        at: ASOF,
        hop: 'standing' as const,
      },
    ]
    const check = (userId: string, audience: 'asker' | 'shared') =>
      Effect.runPromise(
        rankChecked(forced, new Map(), {
          user: { id: userId },
          audience,
          asOf: ASOF,
          budgetChars: 8000,
        }).pipe(
          Effect.map((r) => r.items.length),
          Effect.catchTag('ContextLeak', (e) => Effect.succeed(e.ref)),
        ),
      )

    expect(await check(f.me.id, 'asker')).toBe(1)
    expect(await check(f.me.id, 'shared')).toBe(ref.line(line.id))
    expect(await check(teammate, 'asker')).toBe(ref.line(line.id))
    expect(await check(admin, 'asker')).toBe(ref.line(line.id))
  })

  it('a deal reads its company’s spaces and conversations as its own', async () => {
    const f = await fixtures()
    const { setValues } = await import('../attributes/values')
    const { interaction, interactionEntity } =
      await import('@spaces/db/schema/interactions')
    const photonics = await f.aSpace('Photonics')
    await f.criteria(photonics.id, 'Light, not copper.')
    const co = await f.company('Lumenco', [photonics.id])
    const made = (
      await f.db
        .insert(f.entity)
        .values({ kind: 'deal', canonicalName: `Lumenco seed ${f.tag}` })
        .returning({ id: f.entity.id })
    ).at(0)
    if (!made) throw new Error('no deal')
    const deal = made.id
    await setValues({
      entityId: deal,
      patch: { stage: 'diligence', company: co },
      actor: { type: 'user', id: f.me.id },
    })
    const call = (
      await f.db
        .insert(interaction)
        .values({
          kind: 'call',
          subject: `Lumenco intro call ${f.tag}`,
          occurredAt: new Date('2026-08-29T11:00:00Z'),
        })
        .returning({ id: interaction.id })
    ).at(0)
    if (!call) throw new Error('no call')
    await f.db
      .insert(interactionEntity)
      .values({ interactionId: call.id, entityId: co })

    // The deal is filed nowhere itself and nobody spoke to "the deal": it
    // reads what its company is filed under and what was said to it.
    const items = (await f.assemble(deal)).items
    expect(ofKind(items, 'criteria').map((l) => l.text)).toEqual([
      'Criteria · Photonics: Light, not copper.',
    ])
    expect(ofKind(items, 'interaction').map((l) => l.text)).toEqual([
      `call on 2026-08-29: Lumenco intro call ${f.tag}`,
    ])
    // A company reads its own, as before, and not its deals' people's.
    expect(
      ofKind((await f.assemble(co)).items, 'interaction').map((l) => l.text),
    ).toEqual([`call on 2026-08-29: Lumenco intro call ${f.tag}`])
  })
})
