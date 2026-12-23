import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

/**
 * Terms follow the record's paths: a workspace-wide term or one scoped to a
 * live space on a path the record is filed under, the nearer space's
 * definition shadowing its ancestor's on one path, both speaking across two.
 * A question asked from a space reads that space's path alone; a space as
 * the subject reads the workspace-wide terms its question names.
 */

const ASOF = '2026-09-10T00:00:00Z'

const fixtures = async () => {
  const { Effect } = await import('effect')
  const { db } = await import('@spaces/db')
  const { entity, entitySpace, space, term } = await import('@spaces/db/schema')
  const { user } = await import('@spaces/db/schema/auth')
  const { eq } = await import('drizzle-orm')
  const { resolveEntity } = await import('../entities/resolve')
  const { assembleProgram } = await import('./assemble')
  const { recordContextProgram } = await import('./record')
  const { setSpaceCriteriaLine, setTermDefinitionLine } =
    await import('../standing/write')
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
  const criteria = (spaceId: string, text: string) =>
    db.transaction((tx) => setSpaceCriteriaLine(tx, me.id, spaceId, text))
  const company = async (
    name: string,
    filed: ReadonlyArray<string>,
    description?: string,
  ) => {
    const co = await resolveEntity({
      kind: 'company',
      name: `${name} ${tag}`,
      keys: { domain: `${name.toLowerCase()}-${tag}.com` },
      source: { class: 'manual' },
    })
    if (description !== undefined)
      await db
        .update(entity)
        .set({ values: { description } })
        .where(eq(entity.id, co.entityId))
    for (const spaceId of filed)
      await db
        .insert(entitySpace)
        .values({ entityId: co.entityId, spaceId, source: 'manual' })
    return co.entityId
  }
  const assemble = (
    entityId: string,
    opts: { taskText?: string; space?: string } = {},
  ) =>
    Effect.runPromise(
      assembleProgram(
        { entityId },
        {
          user: { id: me.id },
          audience: 'asker',
          asOf: ASOF,
          budgetChars: 8000,
          ...opts,
        },
      ).pipe(Effect.provide(SimilarLaneEmpty)),
    )
  const context = (entityId: string, opts: { taskText?: string } = {}) =>
    Effect.runPromise(
      recordContextProgram({
        entityId,
        user: { id: me.id },
        audience: 'asker',
        asOf: ASOF,
        budgetChars: 8000,
        ...opts,
      }).pipe(Effect.provide(SimilarLaneEmpty)),
    )
  return { tag, aSpace, aTerm, criteria, company, assemble, context }
}

const glossary = (items: ReadonlyArray<{ kind: string; text: string }>) =>
  items.filter((i) => i.kind === 'glossary').map((i) => i.text)

describe('terms along a record’s paths', () => {
  it('reads a term scoped to its own path and never one scoped elsewhere', async () => {
    const f = await fixtures()
    const aero = await f.aSpace('Aerospace')
    const bio = await f.aSpace('Biotech')
    const word = `Stage${f.tag}`
    await f.aTerm(word, 'Flight-test milestone.', aero.id)
    await f.aTerm(word, 'Clinical phase.', bio.id)
    const co = await f.company('Rocketco', [aero.id])

    const ctx = await f.context(co, { taskText: `What ${word} is it at?` })
    expect(glossary(ctx.items)).toEqual([
      `${word} (in Aerospace): Flight-test milestone.`,
    ])
  })

  it('reads both definitions across two paths, each labelled, and only the nearer on one path', async () => {
    const f = await fixtures()
    const aero = await f.aSpace('Aerospace')
    const bio = await f.aSpace('Biotech')
    const word = `Stage${f.tag}`
    await f.aTerm(word, 'Flight-test milestone.', aero.id)
    await f.aTerm(word, 'Clinical phase.', bio.id)
    const both = await f.company('Dualco', [aero.id, bio.id])
    expect(
      glossary((await f.context(both, { taskText: word })).items).sort(),
    ).toEqual([
      `${word} (in Aerospace): Flight-test milestone.`,
      `${word} (in Biotech): Clinical phase.`,
    ])

    // Root and leaf define the same word, case aside: the leaf speaks.
    const energy = await f.aSpace('Energy')
    const storage = await f.aSpace('Storage', energy)
    const grid = await f.aSpace('Grid', storage)
    const round = `Round${f.tag}`
    await f.aTerm(round, 'Any priced round.', energy.id)
    await f.aTerm(round.toUpperCase(), 'A project-finance close.', grid.id)
    const gridco = await f.company('Gridco', [grid.id])
    expect(
      glossary((await f.context(gridco, { taskText: round })).items),
    ).toEqual([`${round.toUpperCase()} (in Grid): A project-finance close.`])

    // Filed on two branches of one tree: each path's nearest speaks.
    const solar = await f.aSpace('Solar', energy)
    const branchy = await f.company('Branchco', [grid.id, solar.id])
    expect(
      glossary((await f.context(branchy, { taskText: round })).items).sort(),
    ).toEqual([
      `${round.toUpperCase()} (in Grid): A project-finance close.`,
      `${round} (in Energy): Any priced round.`,
    ])
  })

  it('reads a workspace-wide term its values name, filed or not, and no scoped one when filed nowhere', async () => {
    const f = await fixtures()
    const aero = await f.aSpace('Aerospace')
    const wide = `Arr${f.tag}`
    const scoped = `Burn${f.tag}`
    await f.aTerm(wide, 'Annual recurring revenue.', null)
    await f.aTerm(scoped, 'Monthly cash out.', aero.id)
    const description = `Grows ${wide} and watches ${scoped}.`

    const filed = await f.company('Filedco', [aero.id], description)
    expect(glossary((await f.context(filed)).items).sort()).toEqual([
      `${wide}: Annual recurring revenue.`,
      `${scoped} (in Aerospace): Monthly cash out.`,
    ])

    const loose = await f.company('Looseco', [], description)
    expect(glossary((await f.context(loose)).items)).toEqual([
      `${wide}: Annual recurring revenue.`,
    ])
  })

  it('asked from a space, reads that path’s criteria and terms for a company not filed there', async () => {
    const f = await fixtures()
    const aero = await f.aSpace('Aerospace')
    const bio = await f.aSpace('Biotech')
    const word = `Stage${f.tag}`
    await f.aTerm(word, 'Flight-test milestone.', aero.id)
    await f.aTerm(word, 'Clinical phase.', bio.id)
    await f.criteria(aero.id, 'Hardware that flies.')
    await f.criteria(bio.id, 'Molecules with a mechanism.')
    const co = await f.company('Rocketco', [aero.id])
    // Its own filing gives the memo and the position; the asked space only
    // changes what stands over it.
    const asked = await f.assemble(co, { taskText: word, space: bio.id })
    expect(glossary(asked.items)).toEqual([
      `${word} (in Biotech): Clinical phase.`,
    ])
    expect(
      asked.items.filter((i) => i.kind === 'criteria').map((i) => i.text),
    ).toEqual(['Criteria · Biotech: Molecules with a mechanism.'])
    expect(asked.items.some((i) => i.text.includes('Aerospace'))).toBe(true)

    // Deterministic: the same inputs, the same items in the same order.
    const again = await f.assemble(co, { taskText: word, space: bio.id })
    expect(again.items.map((i) => i.ref)).toEqual(asked.items.map((i) => i.ref))

    const { Effect, Exit } = await import('effect')
    const { assembleProgram } = await import('./assemble')
    const { SimilarLaneEmpty } = await import('../../context/similar-lane')
    const gone = await Effect.runPromiseExit(
      assembleProgram(
        { entityId: co },
        {
          user: { id: 'nobody' },
          audience: 'asker',
          asOf: ASOF,
          budgetChars: 8000,
          space: randomUUID(),
        },
      ).pipe(Effect.provide(SimilarLaneEmpty)),
    )
    expect(Exit.isFailure(gone)).toBe(true)
    expect(JSON.stringify(gone)).toContain('Space not found')
  })

  it('a space as the subject reads its path’s terms and a workspace-wide one its question names', async () => {
    const f = await fixtures()
    const energy = await f.aSpace('Energy')
    const grid = await f.aSpace('Grid', energy)
    const round = `Round${f.tag}`
    const wide = `Arr${f.tag}`
    const unasked = `Churn${f.tag}`
    await f.aTerm(round, 'Any priced round.', energy.id)
    await f.aTerm(round, 'A project-finance close.', grid.id)
    await f.aTerm(wide, 'Annual recurring revenue.', null)
    await f.aTerm(unasked, 'Customers lost.', null)

    const asked = await f.assemble(grid.id, { taskText: `Who has ${wide}?` })
    expect(asked.seed.kind).toBe('space')
    expect(glossary(asked.items).sort()).toEqual([
      `${wide}: Annual recurring revenue.`,
      `${round} (in Grid): A project-finance close.`,
    ])
    // Unasked, only its path speaks.
    expect(glossary((await f.assemble(grid.id)).items)).toEqual([
      `${round} (in Grid): A project-finance close.`,
    ])
  })
})
