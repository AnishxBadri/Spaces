import { Effect } from 'effect'
import { asc, eq, isNull, or, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import { space, term } from '@spaces/db/schema'
import { liveDefinition } from '@spaces/core/writes/standing/read'
import { createTermProgram } from '#/lib/glossary/write-term'
import { createSpaceRow } from '#/lib/server/shared'
import {
  applySpaceTemplateProgram,
  saveSpaceAsTemplateProgram,
} from './template'
import { FIXTURE_ACTOR } from '../../../vitest.seed'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * A space template carries its source's glossary terms. Stamped where the
 * new space already inherits a term with the same definition, the copy
 * would show twice in its glossary; stamped anywhere else, or over an
 * inherited term it deliberately redefines, it must still be written.
 */

const me = FIXTURE_ACTOR.id
let n = 0
const tag = () => `${String(++n)}${Math.random().toString(36).slice(2, 6)}`

const aSpace = (name: string, parentId: string | null = null) =>
  createSpaceRow(`${name} ${tag()}`, parentId, me)

const aTerm = (name: string, definitionMd: string, spaceId: string | null) =>
  Effect.runPromise(
    createTermProgram(me, { name, aliases: [], definitionMd, spaceId }),
  )

const save = async (spaceId: string) =>
  (
    await Effect.runPromise(
      saveSpaceAsTemplateProgram(me, { spaceId, name: `Breakdown ${tag()}` }),
    )
  ).id

const stamp = async (templateId: string, name: string, parentId?: string) =>
  (
    await Effect.runPromise(
      applySpaceTemplateProgram(me, {
        templateId,
        name,
        ...(parentId ? { parentId } : {}),
      }),
    )
  ).id

/** A space's glossary as its page reads it: own, ancestors' and global. */
const glossaryOf = (spaceId: string) =>
  db
    .select({
      name: term.name,
      spaceId: term.spaceId,
      definition: liveDefinition(term.entityId),
    })
    .from(term)
    .where(
      or(
        isNull(term.spaceId),
        sql`${term.spaceId} in (
          select anc.entity_id from space anc
          join space self on self.entity_id = ${spaceId}
          where anc.path @> self.path
        )`,
      ),
    )
    .orderBy(asc(term.name))

const namesOf = async (spaceId: string, among: ReadonlyArray<string>) =>
  (await glossaryOf(spaceId))
    .map((t) => t.name)
    .filter((name) => among.includes(name))

const ownTerms = (spaceId: string) =>
  db.select({ name: term.name }).from(term).where(eq(term.spaceId, spaceId))

const counts = async () => ({
  spaces: (await db.select({ id: space.entityId }).from(space)).length,
  terms: (await db.select({ id: term.entityId }).from(term)).length,
})

describe('stamping a space template', () => {
  it('stamped under its own source, each inherited term shows once', async () => {
    const source = await aSpace('Grid storage')
    const kiln = `Kiln ${tag()}`
    const flux = `Flux ${tag()}`
    await aTerm(kiln, 'A furnace for firing.', source)
    await aTerm(flux, 'Flow per unit area.', source)

    const child = await stamp(await save(source), `Sub ${tag()}`, source)

    expect(await namesOf(child, [kiln, flux])).toEqual(
      [kiln, flux].sort((a, b) => a.localeCompare(b)),
    )
    expect(await ownTerms(child)).toEqual([])
  })

  it('stamped below its own descendant, a nested child also skips', async () => {
    const top = await aSpace('Energy')
    const source = await aSpace('Solar', top)
    const nested = await aSpace('Panels', source)
    const ohm = `Ohm ${tag()}`
    await aTerm(ohm, 'Unit of resistance.', nested)

    const copy = await stamp(await save(source), `Copy ${tag()}`, nested)
    const nestedCopy = (
      await db
        .select({ id: space.entityId })
        .from(space)
        .where(eq(space.parentId, copy))
    ).at(0)
    expect(nestedCopy).toBeDefined()
    if (!nestedCopy) return
    // `nested` defines Ohm and is an ancestor of the stamped copy of itself.
    expect(await namesOf(nestedCopy.id, [ohm])).toEqual([ohm])
    expect(await ownTerms(nestedCopy.id)).toEqual([])
  })

  it('an inherited namesake with another definition is still stamped', async () => {
    const parent = await aSpace('Hydro')
    const source = await aSpace('Turbines', parent)
    const head = `Head ${tag()}`
    await aTerm(head, 'Vertical drop of water.', source)
    const template = await save(source)
    // The parent now says something else; the stamp's copy is an override.
    await aTerm(head, 'The person in charge.', parent)

    const child = await stamp(template, `Unit ${tag()}`, parent)

    expect(await ownTerms(child)).toEqual([{ name: head }])
  })

  it('only the nearest inherited namesake decides', async () => {
    const grand = await aSpace('Transport')
    const parent = await aSpace('Rail', grand)
    const gauge = `Gauge ${tag()}`
    await aTerm(gauge, 'Track width.', grand)
    await aTerm(gauge, 'A measuring instrument.', parent)
    const sourceA = await aSpace('Source A')
    await aTerm(gauge, 'Track width.', sourceA)
    const sourceB = await aSpace('Source B')
    await aTerm(gauge, 'A measuring instrument.', sourceB)

    // The parent's override is what the child would read; the template's
    // text matches only the grandparent's, so the copy must be written.
    const overridden = await stamp(await save(sourceA), `Line ${tag()}`, parent)
    expect(await ownTerms(overridden)).toEqual([{ name: gauge }])
    const read = (await glossaryOf(overridden)).filter(
      (t) => t.spaceId === overridden,
    )
    expect(read.map((t) => t.definition.trim())).toEqual(['Track width.'])

    const same = await stamp(await save(sourceB), `Spur ${tag()}`, parent)
    expect(await ownTerms(same)).toEqual([])
  })

  it('a workspace-wide namesake does not decide under an ancestor that defines the name', async () => {
    const parent = await aSpace('Shipping')
    const draft = `Draft ${tag()}`
    await aTerm(draft, 'Depth below waterline.', null)
    await aTerm(draft, 'A preliminary version.', parent)
    const source = await aSpace('Source C')
    await aTerm(draft, 'Depth below waterline.', source)

    const child = await stamp(await save(source), `Hull ${tag()}`, parent)

    expect(await ownTerms(child)).toEqual([{ name: draft }])
  })

  it('a workspace-wide term with the same definition is not copied', async () => {
    const source = await aSpace('Wind')
    const yaw = `Yaw ${tag()}`
    await aTerm(yaw, 'Rotation about the vertical axis.', source)
    const template = await save(source)
    await aTerm(yaw.toUpperCase(), '  Rotation about the vertical axis. ', null)

    const elsewhere = await aSpace('Unrelated')
    const child = await stamp(template, `Farm ${tag()}`, elsewhere)

    expect(await ownTerms(child)).toEqual([])
  })

  it('stamped at a root or under an unrelated space, the terms are copied', async () => {
    const source = await aSpace('Nuclear')
    const neutron = `Neutron ${tag()}`
    await aTerm(neutron, 'An uncharged particle.', source)
    const template = await save(source)
    const unrelated = await aSpace('Biotech')

    const atRoot = await stamp(template, `Fission ${tag()}`)
    const under = await stamp(template, `Isotopes ${tag()}`, unrelated)

    expect(await ownTerms(atRoot)).toEqual([{ name: neutron }])
    expect(await ownTerms(under)).toEqual([{ name: neutron }])
  })

  it('stamping the same template twice changes nothing the second time', async () => {
    const parent = await aSpace('Mining')
    const source = await aSpace('Copper', parent)
    await aSpace('Smelting', source)
    await aTerm(`Ore ${tag()}`, 'Rock bearing metal.', source)
    await aTerm(`Slag ${tag()}`, 'Waste from smelting.', parent)
    const template = await save(source)
    const places = [undefined, parent, source]

    for (const place of places) {
      const name = `Again ${tag()}`
      const first = await stamp(template, name, place)
      const once = await counts()
      const second = await stamp(template, name, place)
      expect(second).toBe(first)
      expect(await counts()).toEqual(once)
    }
  })
})
