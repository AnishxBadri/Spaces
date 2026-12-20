import { randomUUID } from 'node:crypto'
import { Cause, Effect, Exit, Option } from 'effect'
import { describe, expect, it } from 'vitest'
import { db } from '@spaces/db'
import { entity, entitySpace, space, term } from '@spaces/db/schema'
import {
  setSpaceCriteriaLine,
  setTermDefinitionLine,
} from '@spaces/core/writes/standing/write'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import { toolRegistry } from './registry'

/**
 * `get_context` with `space`: the record is read from that space's path,
 * criteria and terms alike, whether or not it is filed there; the space is
 * named as `query_records` names one, and an unknown one is refused.
 */

const tag = randomUUID().slice(0, 6)
const caller = {
  userId: FIXTURE_ACTOR.id,
  proposer: { kind: 'token' as const, tokenId: 'get-context-test' },
}

const call = (input: unknown) =>
  Effect.runPromiseExit(toolRegistry.call('get_context', caller, input))

async function anEntity(kind: 'company' | 'space' | 'term', name: string) {
  const row = (
    await db
      .insert(entity)
      .values({ kind, canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!row) throw new Error(`no ${kind}`)
  return row.id
}

async function aSpace(name: string) {
  const id = await anEntity('space', name)
  const slug = `${name.toLowerCase()}_${tag}`
  await db.insert(space).values({ entityId: id, slug, path: slug })
  return id
}

async function aTerm(name: string, definition: string, spaceId: string) {
  const id = await anEntity('term', name)
  await db.insert(term).values({ entityId: id, name, spaceId })
  await db.transaction((tx) =>
    setTermDefinitionLine(tx, FIXTURE_ACTOR.id, id, definition),
  )
}

describe('get_context with a space', () => {
  it('reads the space’s criteria and terms for a company not filed there, and refuses an unknown space by name', async () => {
    const aero = await aSpace(`Aerospace${tag}`)
    const bio = await aSpace(`Biotech${tag}`)
    const word = `Stage${tag}`
    await aTerm(word, 'Flight-test milestone.', aero)
    await aTerm(word, 'Clinical phase.', bio)
    await db.transaction((tx) =>
      setSpaceCriteriaLine(tx, FIXTURE_ACTOR.id, bio, 'Molecules only.'),
    )
    const co = await anEntity('company', `Rocketco ${tag}`)
    await db.insert(entitySpace).values({ entityId: co, spaceId: aero })

    const exit = await call({ entity: co, task: word, space: `Biotech${tag}` })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    const out = JSON.stringify(exit.value.value)
    expect(out).toContain(`Criteria · Biotech${tag}: Molecules only.`)
    expect(out).toContain(`${word} (in Biotech${tag}): Clinical phase.`)
    expect(out).not.toContain('Flight-test milestone.')

    const refused = await call({ entity: co, space: 'Nowhere' })
    if (Exit.isSuccess(refused)) throw new Error('expected a refusal')
    const failure = Cause.findErrorOption(refused.cause)
    expect(Option.isSome(failure) && failure.value.message).toBe(
      'No space "Nowhere"',
    )
  })
})
